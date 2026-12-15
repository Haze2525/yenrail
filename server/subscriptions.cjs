// Subscriptions for a shop: the buyer signs once, the shop is paid every period. Nothing is held by anyone.
//
//   const { createSubscriptions } = require("yenrail/subscriptions");
//   const subs = createSubscriptions({ contract: SUBSCRIPTIONS, rpcUrl, payeeKey: XPUB, gasWallet, onEvent });
//   app.use("/subs", subs.handler);                                          // line 1 (server)
//   const s = await subs.createPlan({ amount: "980", interval: "month" });    // when the buyer chooses a plan
//   Yenrail.subscribeButton("#sub", { endpoint: "/subs", subscription: s.id })   // line 2 (page)
//   subs.watch();                                                            // collects each period when it opens
//
// How the money moves: the buyer signs a mandate for the Subscriptions contract (amount per period, interval, number
// of periods, this shop's address) and a permit for the token. The contract lets anyone collect each period once,
// inside its window, and only to the address the buyer signed. A period not collected in its window is skipped; it
// is never charged late. The buyer cancels with one signature (no gas); the shop cancels through its gas wallet,
// which the plan names as its canceller (it can cancel and nothing else).
const crypto = require("node:crypto");
const { ethers } = require("ethers");
const Yenrail = require("../sdk/yenrail.js");
const S = require("./shop-api.cjs");
const { createEventLog } = require("./events.cjs");
const { createReceiving, RANGES } = require("./receiving.cjs");
const { PROJECT_FEE, projectChain } = require("./checkout.cjs");

const PLAN_TUPLE = "(address token,address payer,address payee,uint256 amount,address feeRecipient,uint256 fee,uint64 start,uint32 interval,uint32 grace,uint32 periods,bytes32 ref,address canceller)";
const ABI = [
  `function begin(${PLAN_TUPLE} p,uint256 deadline,bytes mandateSig,(uint256 value,uint256 deadline,uint8 v,bytes32 r,bytes32 s) permit) returns (bytes32)`,
  `function collect(${PLAN_TUPLE} p)`,
  `function cancel(${PLAN_TUPLE} p)`,
  `function cancelBySig(${PLAN_TUPLE} p,address by,uint256 deadline,bytes sig)`,
  `function idOf(${PLAN_TUPLE} p) pure returns (bytes32)`,
  `function due(${PLAN_TUPLE} p) view returns (bool open,uint32 period)`,
  "function states(bytes32) view returns (bool begun,bool cancelled,uint32 next,uint32 collected)",
  `event Begun(bytes32 indexed id,address indexed payer,address indexed payee,bytes32 ref,${PLAN_TUPLE} plan)`,
  "event Collected(bytes32 indexed id,uint32 indexed period,uint256 amount,uint256 feePaid)",
  "event Cancelled(bytes32 indexed id,address indexed by)",
];
const TOKEN_ABI = ["function nonces(address) view returns (uint256)", "function balanceOf(address) view returns (uint256)", "function allowance(address,address) view returns (uint256)"];

const PLAN_TYPES = [
  { name: "token", type: "address" }, { name: "payer", type: "address" }, { name: "payee", type: "address" }, { name: "amount", type: "uint256" },
  { name: "feeRecipient", type: "address" }, { name: "fee", type: "uint256" }, { name: "start", type: "uint64" }, { name: "interval", type: "uint32" },
  { name: "grace", type: "uint32" }, { name: "periods", type: "uint32" }, { name: "ref", type: "bytes32" }, { name: "canceller", type: "address" },
];
const MANDATE_TYPES = { Mandate: [{ name: "plan", type: "Plan" }, { name: "deadline", type: "uint256" }], Plan: PLAN_TYPES };
const CANCEL_TYPES = { Cancel: [{ name: "id", type: "bytes32" }, { name: "deadline", type: "uint256" }] };
const PERMIT_TYPES = { Permit: [{ name: "owner", type: "address" }, { name: "spender", type: "address" }, { name: "value", type: "uint256" }, { name: "nonce", type: "uint256" }, { name: "deadline", type: "uint256" }] };

const DAY = 86400;
// A calendar month varies; a period here is a fixed number of seconds. "month" is 30 days, and the buyer sees it so.
const INTERVALS = { day: DAY, week: 7 * DAY, month: 30 * DAY, year: 365 * DAY };
const TEST_CHAINS = new Set([31337, 1337, 80002, 11155111]);

class SubscriptionError extends Error {
  constructor(code, message, status) {
    super(message);
    this.name = "SubscriptionError";
    this.code = code;
    this.status = status || 400;
  }
}

const same = (a, b) => !!a && !!b && a.toLowerCase() === b.toLowerCase();

function memoryStore() {
  const m = new Map();
  return { get: (id) => m.get(id) || null, set: (id, v) => void m.set(id, v), list: () => [...m.values()] };
}

/**
 * @param {object} o
 * @param {string} o.contract the deployed Subscriptions contract
 * @param {string} [o.payee] the shop's wallet, or
 * @param {string} [o.payeeKey] the shop's xpub: every subscription is paid to an address of its own (docs/PRIVACY.md)
 * @param {import('ethers').Signer} o.gasWallet sends the buyer's signed mandate and collects each period; it is also each plan's canceller unless o.canceller says otherwise. Holds the chain's coin only
 * @param {import('ethers').Signer|null} [o.canceller] the key that cancels for the shop (default the gas wallet; null: only the payer and payee can cancel). A leaked canceller can end subscriptions and nothing else
 * @param {string} [o.token] EIP-2612 token; omit token, tokenName, tokenVersion and decimals for JPYC on Polygon
 * @param {number} [o.chainId] @param {string} [o.rpcUrl] @param {import('ethers').Provider} [o.provider]
 * @param {string} [o.fee] per period, in token units, taken out of the amount. Needs feeRecipient
 * @param {string} [o.feeRecipient]
 * @param {number} [o.graceDays] how long after a period opens it can still be collected (default 3)
 * @param {number} [o.allowancePeriods] the permit covers this many periods of the plan (default: all of them). It is added to
 *        what the buyer already allows the contract (a permit replaces an allowance, so a second subscription must not cut the first's)
 * @param {(type:string, sub:object, extra?:object)=>any} [o.onEvent] subscription.begun | .collected | .missed | .cancelled | .completed
 * @param {{url:string,secret:string}[]} [o.webhooks] the same events, signed (docs/API.md). Kept in the store until each endpoint
 *        has answered (server/events.cjs): a restart sends what was owed, and watch() picks it up
 * @param {number[]} [o.webhookRetryMs] waits between tries of a failed delivery
 * @param {number} [o.eventKeepDays] how long delivered events stay in the store (default 90)
 * @param {(address:string)=>Promise<boolean>} [o.screen] true if this payer must be refused (sanctions lists)
 * @param {{perMinute?:number,trustProxy?:boolean}} [o.rateLimit] public POSTs a client may make in a minute (default 120; server/limit.cjs)
 * @param {{get:Function,set:Function,list?:Function}} [o.store]
 * @param {number} [o.confirmations]
 */
function createSubscriptions(input) {
  let o = input || {};
  if (!o.token) {
    const chainId = o.chainId ?? 137;
    o = Object.assign({ symbol: "JPYC" }, Yenrail.token(chainId, "JPYC"), o, { chainId });
  }
  if (o.contract === undefined && projectChain(o.chainId, o.token)) o = Object.assign({}, o, { contract: PROJECT_FEE.subscriptions }); // the one deployed for everyone
  if (!ethers.isAddress(o.contract)) throw new SubscriptionError("bad_config", "contract must be the Subscriptions address");
  if (!ethers.isAddress(o.token)) throw new SubscriptionError("bad_config", "token must be an address");
  if (o.payee != null ? !ethers.isAddress(o.payee) : !o.payeeKey) throw new SubscriptionError("bad_config", "payee must be an address (or give payeeKey)");
  if (!o.gasWallet) throw new SubscriptionError("bad_config", "gasWallet is needed: it sends the mandate and collects each period");
  if (!o.tokenName || !o.tokenVersion || o.decimals == null || o.chainId == null) throw new SubscriptionError("bad_config", "tokenName, tokenVersion, decimals and chainId are required");
  // JPYC on Polygon: the project's fee (PROJECT_FEE.amount) per period unless the shop sets a fee of its own (fee: "0" for none), as in the checkout
  if (o.fee === undefined && projectChain(o.chainId, o.token)) o = Object.assign({}, o, { fee: PROJECT_FEE.amount, feeRecipient: PROJECT_FEE.recipient });
  const feeRaw = ethers.parseUnits(String(o.fee || "0"), o.decimals);
  if (feeRaw > 0n && !ethers.isAddress(o.feeRecipient)) throw new SubscriptionError("bad_config", "a fee needs a feeRecipient address");
  const provider = o.provider || o.gasWallet.provider || new ethers.JsonRpcProvider(o.rpcUrl, Number(o.chainId), { staticNetwork: true, cacheTimeout: -1 }); // no result cache: the gas wallet's count is read fresh
  const store = o.store || memoryStore();
  let receiving;
  try {
    receiving = o.payeeKey ? createReceiving(o.payeeKey, store, RANGES.subscriptions) : null;
  } catch (e) {
    throw new SubscriptionError("bad_config", e.message);
  }
  let endpoints;
  try {
    endpoints = S.checkEndpoints(o.webhooks);
  } catch (e) {
    throw new SubscriptionError("bad_config", e.message);
  }
  const hooks = endpoints && endpoints.length ? createEventLog({ store, endpoints, retryMs: o.webhookRetryMs, guard: o.webhookGuard, keepDays: o.eventKeepDays, log: (m) => console.error("[subscriptions webhooks]", m) }) : null;
  const contractRead = new ethers.Contract(o.contract, ABI, provider);
  const contractWrite = new ethers.Contract(o.contract, ABI, o.gasWallet);
  const iface = contractRead.interface;
  const tokenRead = new ethers.Contract(o.token, TOKEN_ABI, provider);
  const confirmations = o.confirmations ?? (Number(o.chainId) === 31337 ? 1 : 5);
  const grace = Math.round((o.graceDays ?? 3) * DAY);
  const allowancePeriods = o.allowancePeriods ?? Infinity;
  if (!store.list) throw new SubscriptionError("bad_config", "store needs list(): each round reads the active subscriptions from it");
  const subsDomain = { name: "Subscriptions", version: "1", chainId: Number(o.chainId), verifyingContract: o.contract };
  const tokenDomain = { name: o.tokenName, version: String(o.tokenVersion), chainId: Number(o.chainId), verifyingContract: o.token };
  const chainNow = async () => (await provider.getBlock("latest")).timestamp;
  const human = (v) => ethers.formatUnits(v, o.decimals).replace(/\.0$/, "");
  // Who may cancel for the shop. Default: the gas wallet. A separate signer keeps cancelling away from the key that runs
  // all day; null: nobody but the payer and the payee (the shop then cannot cancel from its server).
  let canceller = null;
  const cancelSigner = o.canceller === undefined ? o.gasWallet : o.canceller;
  const cancellerAddress = async () => (canceller ??= cancelSigner ? await cancelSigner.getAddress() : ethers.ZeroAddress);
  let queue = Promise.resolve(); // the gas wallet sends one transaction at a time
  const sendTx = (fn) => {
    const run = queue.then(async () => {
      const tx = await fn();
      const receipt = await tx.wait(confirmations);
      if (!receipt || receipt.status !== 1) throw new SubscriptionError("failed", "The transaction failed", 502);
      return receipt;
    });
    queue = run.catch(() => {});
    return run;
  };

  const load = async (id) => {
    const s = typeof id === "string" && /^sub_[0-9a-f]{32}$/.test(id) ? await store.get(id) : null;
    if (!s) throw new SubscriptionError("no_subscription", "Unknown subscription", 404);
    return s;
  };
  const save = (s) => store.set(s.id, s);
  const limiter = require("./limit.cjs").createLimiter(o.rateLimit || {});
  const planArgs = (p) => [p.token, p.payer, p.payee, BigInt(p.amount), p.feeRecipient, BigInt(p.fee), BigInt(p.start), Number(p.interval), Number(p.grace), Number(p.periods), p.ref, p.canceller];
  const planMsg = (p) => ({ token: p.token, payer: p.payer, payee: p.payee, amount: BigInt(p.amount), feeRecipient: p.feeRecipient, fee: BigInt(p.fee), start: BigInt(p.start), interval: Number(p.interval), grace: Number(p.grace), periods: Number(p.periods), ref: p.ref, canceller: p.canceller });

  async function emit(type, s, extra) {
    if (o.onEvent) {
      try {
        await o.onEvent(type, s, extra || {});
      } catch (e) {
        console.error("[subscriptions] onEvent", e);
      }
    }
    if (hooks) {
      const event = { object: "event", id: S.eventId(type, `${s.id}:${extra && extra.period != null ? extra.period : ""}`), type, createdAt: new Date().toISOString(), data: publicView(s) };
      hooks.emit(event).catch((e) => console.error("[subscriptions] event", event.id, e.message));
    }
  }

  /** What the buyer's page may see. */
  function publicView(s) {
    const interval = Number(s.interval);
    const start = s.plan ? Number(s.plan.start) : null;
    return {
      id: s.id, status: s.status, amount: s.amount, symbol: o.symbol || "", memo: s.memo, interval, intervalName: s.intervalName, periods: s.periods,
      payee: s.payee, token: o.token, chainId: Number(o.chainId), fee: human(feeRaw), payer: s.payer || null,
      collected: (s.collected || []).length, missed: (s.missed || []).length, startedAt: start ? start * 1000 : null,
      nextAt: start && s.status === "active" ? (start + interval * ((s.next ?? 0))) * 1000 : null, expiresAt: s.expiresAt, cancelledAt: s.cancelledAt || null,
    };
  }

  /** input: { amount (per period, token units), interval ("month"|"week"|"year"|"day"|seconds), periods? (default 12), memo?, orderId?, expiresInMinutes? (default 1440),
   *          customer? (your customer id: all of this customer's subscriptions are paid to one address of their own) } */
  async function createPlan(inputPlan) {
    const i = inputPlan || {};
    let raw;
    try {
      raw = ethers.parseUnits(String(i.amount), o.decimals);
    } catch (e) {
      throw new SubscriptionError("bad_amount", "Malformed amount");
    }
    if (raw <= feeRaw) throw new SubscriptionError("bad_amount", "The amount must be more than the fee");
    const intervalName = typeof i.interval === "string" ? i.interval : null;
    const interval = intervalName ? INTERVALS[intervalName] : Number(i.interval);
    const minInterval = TEST_CHAINS.has(Number(o.chainId)) ? 60 : DAY;
    if (!Number.isInteger(interval) || interval < minInterval || interval > 366 * DAY) throw new SubscriptionError("bad_interval", "interval must be day, week, month, year or seconds (a day or more)");
    const periods = i.periods == null ? 12 : Number(i.periods);
    if (!Number.isInteger(periods) || periods < 1 || periods > 1200) throw new SubscriptionError("bad_periods", "periods must be from 1 to 1200");
    const id = "sub_" + crypto.randomBytes(16).toString("hex");
    if (i.customer != null && !receiving) throw new SubscriptionError("bad_config", "customer needs payeeKey (an address per customer)");
    let fresh = null;
    try {
      fresh = receiving ? await (i.customer != null ? receiving.forCustomer(i.customer) : receiving.take()) : null;
    } catch (e) {
      throw new SubscriptionError("bad_customer", e.message);
    }
    const s = {
      id, status: "open", amount: human(raw), interval, intervalName, periods, memo: i.memo ? String(i.memo).slice(0, 140) : "", orderId: i.orderId ?? null,
      payee: fresh ? fresh.address : o.payee, payeeIndex: fresh ? fresh.index : null, createdAt: Date.now(),
      expiresAt: Date.now() + Math.round((i.expiresInMinutes ?? 1440) * 60000), plan: null, payer: null, collected: [], missed: [], next: 0,
    };
    await save(s);
    return s;
  }

  /** The buyer's wallet is known: fix the plan (it starts now) and return what to sign. body: { subscriptionId, payer } */
  async function prepare(body) {
    const s = await load(body.subscriptionId);
    if (s.status !== "open") throw new SubscriptionError("not_open", "This subscription has already begun or ended", 409);
    if (Date.now() > s.expiresAt) throw new SubscriptionError("expired", "This offer has expired");
    if (!ethers.isAddress(body.payer) || same(body.payer, s.payee) || same(body.payer, o.payee)) throw new SubscriptionError("bad_payer", "Malformed payer address");
    if (o.screen && (await o.screen(body.payer))) throw new SubscriptionError("refused", "This wallet cannot pay here");
    const payer = ethers.getAddress(body.payer);
    const now = await chainNow();
    const plan = {
      token: o.token, payer, payee: s.payee, amount: ethers.parseUnits(s.amount, o.decimals).toString(), feeRecipient: feeRaw > 0n ? o.feeRecipient : ethers.ZeroAddress,
      fee: feeRaw.toString(), start: String(now), interval: String(s.interval), grace: String(Math.min(grace, s.interval)),
      periods: String(s.periods), ref: ethers.id(s.id), canceller: await cancellerAddress(),
    };
    const deadline = now + 1800;
    // A permit SETS the allowance. This buyer may already allow the contract for other subscriptions: add to it.
    const needed = BigInt(plan.amount) * BigInt(Math.min(s.periods, allowancePeriods));
    const current = await tokenRead.allowance(payer, o.contract);
    const allowance = current >= ethers.MaxUint256 - needed ? ethers.MaxUint256 : current + needed;
    const nonce = await tokenRead.nonces(payer);
    Object.assign(s, { plan, payer, deadline, permitValue: allowance.toString() });
    await save(s);
    return {
      subscription: publicView(s),
      mandate: { domain: subsDomain, types: MANDATE_TYPES, primaryType: "Mandate", message: { plan: stringy(planMsg(plan)), deadline: String(deadline) } },
      permit: { domain: tokenDomain, types: PERMIT_TYPES, primaryType: "Permit", message: { owner: payer, spender: o.contract, value: allowance.toString(), nonce: nonce.toString(), deadline: String(deadline) } },
    };
  }
  const stringy = (m) => Object.fromEntries(Object.entries(m).map(([k, v]) => [k, typeof v === "bigint" || typeof v === "number" ? String(v) : v]));

  /** body: { subscriptionId, mandateSig, permitSig? } — permitSig may be left out if the buyer already set an allowance. */
  const beginning = new Map(); // one begin per subscription at a time: a second request waits and sees the result
  function begin(body) {
    const key = String(body && body.subscriptionId);
    const prev = beginning.get(key) || Promise.resolve();
    const run = prev.catch(() => {}).then(() => beginOnce(body));
    beginning.set(key, run);
    run.finally(() => beginning.get(key) === run && beginning.delete(key)).catch(() => {});
    return run;
  }
  async function beginOnce(body) {
    const s = await load(body.subscriptionId);
    if (s.status === "active") return s;
    if (s.status !== "open" || !s.plan) throw new SubscriptionError("not_prepared", "Ask for the plan to sign first", 409);
    const plan = s.plan;
    let signer;
    try {
      signer = ethers.verifyTypedData(subsDomain, MANDATE_TYPES, { plan: planMsg(plan), deadline: s.deadline }, body.mandateSig);
    } catch (e) {
      signer = null;
    }
    if (!same(signer, plan.payer)) throw new SubscriptionError("rejected", "The signature does not match this plan");
    let permit = { value: 0, deadline: 0, v: 0, r: ethers.ZeroHash, s: ethers.ZeroHash };
    if (body.permitSig) {
      let sig;
      try {
        sig = ethers.Signature.from(body.permitSig);
      } catch (e) {
        throw new SubscriptionError("rejected", "Malformed permit signature");
      }
      permit = { value: BigInt(s.permitValue), deadline: s.deadline, v: sig.v, r: sig.r, s: sig.s };
    }
    const args = [planArgs(plan), s.deadline, body.mandateSig, permit];
    // Anyone may send a signed mandate (the result is the same), so someone who saw it in a pending transaction can
    // send it first. The subscription has then begun and the buyer has paid: say so instead of reporting a failure.
    const begunByOther = async () => {
      const subId = await contractRead.idOf(planArgs(plan));
      const st = await contractRead.states(subId);
      if (!st.begun) return null;
      Object.assign(s, { status: "active", beganAt: Date.now(), txHash: null, subId });
      await save(s);
      await emit("subscription.begun", s);
      await adoptCollected(s, st);
      return s;
    };
    let receipt;
    try {
      await contractWrite.begin.staticCall(...args);
      receipt = await sendTx(() => contractWrite.begin(...args));
    } catch (e) {
      const adopted = await begunByOther().catch(() => null);
      if (adopted) return adopted;
      if (e instanceof SubscriptionError) throw e;
      throw new SubscriptionError("rejected", "The chain refused it (signature, balance or allowance)");
    }
    s.status = "active";
    s.beganAt = Date.now();
    s.txHash = receipt.hash;
    s.subId = await contractRead.idOf(planArgs(plan));
    applyLogs(s, receipt);
    await save(s);
    await emit("subscription.begun", s);
    for (const c of s.collected) if (c.txHash === receipt.hash) await emit("subscription.collected", s, { period: c.period });
    return s;
  }

  /** A period someone else collected (anyone may call collect; the money went where the mandate says): the contract's
   *  state shows it, since `next` is one past the last period collected. Without this the period would be noted as missed. */
  async function adoptCollected(s, st) {
    const k = Number(st.next) - 1;
    if (k < 0 || Number(st.collected) <= s.collected.length || s.collected.some((c) => c.period === k)) return false;
    s.missed = s.missed.filter((m) => m !== k);
    s.collected.push({ period: k, txHash: null, at: Date.now(), feePaid: null });
    s.next = Math.max(s.next ?? 0, k + 1);
    s.lastError = null;
    await save(s);
    await emit("subscription.collected", s, { period: k });
    return true;
  }

  function applyLogs(s, receipt) {
    for (const l of receipt.logs) {
      if (!same(l.address, o.contract)) continue;
      let ev;
      try {
        ev = iface.parseLog(l);
      } catch (e) {
        continue;
      }
      if (!ev || (s.subId && ev.args.id !== s.subId)) continue;
      if (ev.name === "Collected") {
        const period = Number(ev.args.period);
        if (!s.collected.some((c) => c.period === period)) s.collected.push({ period, txHash: receipt.hash, at: Date.now(), feePaid: human(ev.args.feePaid) });
        s.next = Math.max(s.next ?? 0, period + 1);
      }
    }
  }

  /** The buyer cancels with a signature (no gas). body: { subscriptionId, by, deadline, sig } */
  async function cancelBySig(body) {
    const s = await load(body.subscriptionId);
    if (s.status !== "active" && s.status !== "open") return s;
    if (!s.plan) {
      Object.assign(s, { status: "cancelled", cancelledAt: Date.now() });
      await save(s);
      return s;
    }
    let args;
    try {
      args = [planArgs(s.plan), ethers.getAddress(String(body.by)), BigInt(body.deadline), ethers.hexlify(body.sig)];
    } catch (e) {
      throw new SubscriptionError("rejected", "Malformed cancellation (by, deadline, sig)");
    }
    try {
      await contractWrite.cancelBySig.staticCall(...args);
    } catch (e) {
      throw new SubscriptionError("rejected", "The cancellation was refused (signature or deadline)");
    }
    await sendTx(() => contractWrite.cancelBySig(...args));
    return markCancelled(s, body.by);
  }

  /** The shop ends a subscription (its gas wallet is the plan's canceller). */
  async function cancel(id) {
    const s = await load(id);
    if (s.status !== "active" && s.status !== "open") return s;
    if (s.status === "active") {
      if (!cancelSigner || s.plan.canceller === ethers.ZeroAddress) throw new SubscriptionError("no_canceller", "This shop has no canceller; only the payer can cancel", 409);
      if ((await cancelSigner.getAddress()) !== ethers.getAddress(s.plan.canceller)) throw new SubscriptionError("no_canceller", "This plan names an earlier canceller; ask the payer to cancel, or use that key", 409);
      const w = cancelSigner === o.gasWallet ? contractWrite : contractWrite.connect(cancelSigner);
      await sendTx(() => w.cancel(planArgs(s.plan)));
    }
    return markCancelled(s, "shop");
  }

  async function markCancelled(s, by) {
    Object.assign(s, { status: "cancelled", cancelledAt: Date.now(), cancelledBy: by });
    await save(s);
    await emit("subscription.cancelled", s);
    return s;
  }

  /** What the buyer signs to cancel. */
  async function cancelRequest(id) {
    const s = await load(id);
    if (s.status !== "active" || !s.plan) throw new SubscriptionError("not_active", "This subscription is not active", 409);
    const deadline = (await chainNow()) + 1800;
    return { domain: subsDomain, types: CANCEL_TYPES, primaryType: "Cancel", message: { id: s.subId, deadline: String(deadline) }, by: s.payer };
  }

  /** One round: collect every period that is open, note the ones missed, notice cancellations made on chain. */
  async function tick() {
    const all = store.list ? (await store.list()).filter((x) => x && typeof x.id === "string" && x.id.startsWith("sub_") && x.status === "active") : [];
    const now = await chainNow();
    for (const s of all) {
      try {
        await step(s, now);
      } catch (e) {
        s.lastError = e.message;
        await save(s);
      }
    }
  }

  async function step(s, now) {
    const p = s.plan;
    const st = await contractRead.states(s.subId);
    if (st.cancelled) return markCancelled(s, "chain");
    await adoptCollected(s, st);
    const start = Number(p.start);
    const interval = Number(p.interval);
    const g = Number(p.grace);
    // periods whose window has passed without a collection are missed for good
    const current = now < start ? -1 : Math.floor((now - start) / interval);
    for (let k = s.next ?? 0; k < Math.min(current + 1, Number(p.periods)); k++) {
      const windowEnd = start + k * interval + g;
      if (now > windowEnd && !s.collected.some((c) => c.period === k) && !s.missed.includes(k)) {
        s.missed.push(k);
        s.next = k + 1;
        await save(s);
        await emit("subscription.missed", s, { period: k });
      }
    }
    const [open, period] = await contractRead.due(planArgs(p));
    if (open) {
      try {
        await contractWrite.collect.staticCall(planArgs(p));
        const receipt = await sendTx(() => contractWrite.collect(planArgs(p)));
        applyLogs(s, receipt);
        s.lastError = null;
        await save(s);
        await emit("subscription.collected", s, { period: Number(period) });
      } catch (e) {
        // no balance or allowance yet: tried again on the next round, until the window closes
        s.lastError = "not collected yet: balance or allowance";
        await save(s);
      }
    }
    const last = Number(p.periods) - 1;
    if (now > start + last * interval + g || s.collected.length + s.missed.length >= Number(p.periods)) {
      s.status = "completed";
      await save(s);
      await emit("subscription.completed", s);
    }
  }

  function watch(everyMs) {
    if (hooks) hooks.resume().catch((e) => console.error("[subscriptions] resume", e.message));
    const t = setInterval(() => tick().catch((e) => console.error("[subscriptions]", e)), everyMs || 60000);
    if (t.unref) t.unref();
    return () => clearInterval(t);
  }

  const readJson = (req) =>
    new Promise((resolve, reject) => {
      if (req.body && typeof req.body === "object") return resolve(req.body);
      let raw = "";
      req.on("data", (c) => {
        raw += c;
        if (raw.length > 10000) reject(new SubscriptionError("too_large", "Request too large", 413));
      });
      req.on("end", () => {
        try {
          resolve(raw ? JSON.parse(raw) : {});
        } catch (e) {
          reject(new SubscriptionError("bad_json", "Malformed JSON"));
        }
      });
      req.on("error", reject);
    });

  /**
   * GET  /subscription/:id          the plan as the button shows it
   * POST /prepare  { subscriptionId, payer }                     what to sign (mandate and permit)
   * POST /begin    { subscriptionId, mandateSig, permitSig? }    the gas wallet begins it (and collects the first period)
   * GET  /subscription/:id/cancel   what the buyer signs to cancel
   * POST /cancel   { subscriptionId, by, deadline, sig }         the gas wallet sends the buyer's cancellation
   */
  async function handler(req, res, next) {
    const send = (status, body) => {
      res.statusCode = status;
      res.setHeader("content-type", "application/json; charset=utf-8");
      res.setHeader("cache-control", "no-store");
      res.setHeader("x-content-type-options", "nosniff");
      res.end(JSON.stringify(body));
    };
    try {
      const path = (req.url || "").split("?")[0];
      let m = path.match(/^\/subscription\/([^/]+)$/);
      if (req.method === "GET" && m) return send(200, publicView(await load(decodeURIComponent(m[1]))));
      m = path.match(/^\/subscription\/([^/]+)\/cancel$/);
      if (req.method === "GET" && m) return send(200, await cancelRequest(decodeURIComponent(m[1])));
      if (req.method === "POST" && limiter.over(req, "sub")) throw new SubscriptionError("too_many_requests", "Too many requests; try again in a minute", 429);
      if (req.method === "POST" && path === "/prepare") return send(200, await prepare(await readJson(req)));
      if (req.method === "POST" && path === "/begin") return send(200, publicView(await begin(await readJson(req))));
      if (req.method === "POST" && path === "/cancel") return send(200, publicView(await cancelBySig(await readJson(req))));
      if (next) return next();
      send(404, { error: { code: "not_found", message: "Not found" } });
    } catch (e) {
      const known = e instanceof SubscriptionError;
      if (!known) console.error("[subscriptions]", e);
      send(known ? e.status : 500, { error: { code: known ? e.code : "server_error", message: known ? e.message : "Server error" } });
    }
  }

  // the events kept for the webhooks: list, get, resend, pending, resume (null without webhooks)
  const events = hooks ? { list: hooks.list, get: hooks.get, resend: hooks.resend, pending: hooks.pending, resume: hooks.resume, stop: hooks.stop, stats: hooks.stats } : null;
  return { createPlan, prepare, begin, cancel, cancelBySig, cancelRequest, tick, watch, handler, publicView, get: load, events };
}

module.exports = { createSubscriptions, SubscriptionError, MANDATE_TYPES, CANCEL_TYPES, PERMIT_TYPES, INTERVALS };
