// Gas station: keeps shops' gas wallets topped up with the chain's coin, so that a shop never has to buy or hold it.
// Run by whoever takes the per-payment fee (the project, on Polygon). It sends the coin from its own wallet to gas
// wallets; it never sends, relays or touches anyone's payment, and holds nobody's tokens.
//
//   const station = createGasStation({ signer, splitter, feeRecipient, token, minFee: "5" });
//   app.use('/gas', station.handler);     // POST /register { address }  → a first, small top-up for a new gas wallet
//   station.watch();                      // reads the chain and tops up the wallets that send fee-paying payments
//
// Who gets topped up, and how much:
//   - A gas wallet that asks (POST /register) gets one small first top-up (`seed`), so it can send its first payment.
//     One per wallet, a few per client address a day, and a total per day: a stranger gains a few yen at most.
//   - After that only wallets that send payments which pay the fee to `feeRecipient` are topped up, when they run low
//     (`low`), back to `target`. What a wallet may be given in total is bounded by the payments it sent
//     (`perPayment` each, on top of the seed): about the gas those payments cost, and no more.
//   - Addresses `screen` refuses (sanctions lists) are never sent anything.
// It is a subsidy, not an exchange: nothing is owed for a fee, and the operator may stop at any time.
"use strict";
const { ethers } = require("ethers");
const { createLimiter } = require("./limit.cjs");

const SPLITTER_ABI = ["event Paid(bytes32 indexed ref,address indexed payer,address indexed payee,address token,uint256 amount,address feeRecipient,uint256 feePaid)"];
const PLAN = "(address token,address payer,address payee,uint256 amount,address feeRecipient,uint256 fee,uint64 start,uint32 interval,uint32 grace,uint32 periods,bytes32 ref,address canceller)";
const SUBS_ABI = [
  "event Collected(bytes32 indexed id,uint32 indexed period,uint256 amount,uint256 feePaid)",
  `function begin(${PLAN} p,uint256 deadline,bytes mandateSig,(uint256 value,uint256 deadline,uint8 v,bytes32 r,bytes32 s) permit) returns (bytes32)`,
  `function collect(${PLAN} p)`,
];

class GasStationError extends Error {
  constructor(code, message, status) {
    super(message);
    this.name = "GasStationError";
    this.code = code;
    this.status = status || 400;
  }
}
const same = (a, b) => !!a && !!b && String(a).toLowerCase() === String(b).toLowerCase();

/**
 * @param {object} o
 * @param {import('ethers').Signer} o.signer the station's wallet: holds the chain's coin and nothing else
 * @param {string} o.splitter the PaySplitter whose payments count
 * @param {string} [o.subscriptions] the Subscriptions contract whose collections count too
 * @param {string} o.feeRecipient payments count when their fee went here
 * @param {string} o.token the token the fee is paid in
 * @param {string} [o.minFee] the least fee that counts, in token units (default "5")
 * @param {number} [o.decimals] the token's decimals (default 18)
 * @param {string} [o.seed] the first top-up for a wallet that asks (default "0.3")
 * @param {string} [o.low] top up when a wallet holds less than this (default "0.3")
 * @param {string} [o.target] top up to this (default "1")
 * @param {string} [o.perPayment] the most a wallet may be given for each fee-paying payment it sent (default "0.15")
 * @param {number} [o.seedsPerDay] first top-ups a day in all (default 50); o.seedsPerClientPerDay per client address (default 3)
 * @param {string} [o.reserve] the station stops sending below this balance of its own (default "0.5")
 * @param {(address:string)=>Promise<boolean>} [o.screen] true if this address must not be sent anything
 * @param {{get:Function,set:Function}} [o.store] keeps what was given and how far the chain was read (default: memory)
 * @param {number} [o.fromBlock] where to start reading (default: the block at the first round)
 * @param {number} [o.confirmations] blocks a payment must be under before it counts (default 5; 1 on a local chain)
 * @param {boolean|number} [o.trustProxy] the number of reverse proxies in front (for the per-client limit)
 */
function createGasStation(o) {
  if (!o || !o.signer || !o.signer.provider) throw new GasStationError("bad_config", "A signer connected to a provider is required");
  for (const k of ["splitter", "feeRecipient", "token"]) if (!ethers.isAddress(o[k] || "")) throw new GasStationError("bad_config", k + " must be an address");
  if (o.subscriptions != null && !ethers.isAddress(o.subscriptions)) throw new GasStationError("bad_config", "subscriptions must be an address");
  const provider = o.signer.provider;
  const coin = (v, d) => ethers.parseEther(String(v ?? d));
  const seed = coin(o.seed, "0.3");
  const low = coin(o.low, "0.3");
  const target = coin(o.target, "1");
  const perPayment = coin(o.perPayment, "0.15");
  const reserve = coin(o.reserve, "0.5");
  if (target <= low) throw new GasStationError("bad_config", "target must be above low");
  const minFee = ethers.parseUnits(String(o.minFee ?? "5"), o.decimals ?? 18);
  const seedsPerDay = o.seedsPerDay ?? 50;
  const seedsPerClient = o.seedsPerClientPerDay ?? 3;
  const mem = new Map();
  const store = o.store || { get: (k) => mem.get(k) || null, set: (k, v) => void mem.set(k, v) };
  const splitterI = new ethers.Interface(SPLITTER_ABI);
  const subsI = new ethers.Interface(SUBS_ABI);
  const limiter = createLimiter({ perMinute: 30, trustProxy: o.trustProxy });
  let chainId = null;
  let me = null;
  let queue = Promise.resolve(); // one transaction at a time from the station's wallet
  const stats = { seeds: 0, topUps: 0, sent: 0n, payments: 0 };

  const chain = async () => chainId ?? (chainId = Number((await provider.getNetwork()).chainId));
  const address = async () => me || (me = ethers.getAddress(await o.signer.getAddress()));
  const confirmations = async () => o.confirmations ?? ((await chain()) === 31337 ? 1 : 5);
  const day = () => new Date().toISOString().slice(0, 10);
  const key = (a) => "gas:" + a.toLowerCase();
  /** What the station knows about a gas wallet: { address, seeded, payments, given (wei, a string) } */
  const wallet = async (a) => (await store.get(key(a))) || { address: ethers.getAddress(a), seeded: false, payments: 0, given: "0" };

  function send(to, value) {
    const run = queue.then(async () => {
      if ((await provider.getBalance(await address())) < value + reserve) throw new GasStationError("station_low", "The gas station is out of funds for now", 503);
      const tx = await o.signer.sendTransaction({ to, value });
      await tx.wait(1).catch(() => {}); // sent: a node that does not answer about it does not undo it (12-14: 500 for a seed that arrived)
      stats.sent += value;
      return tx.hash;
    });
    queue = run.catch(() => {});
    return run;
  }

  /** A gas wallet asks for its first top-up. body: { address }, client: who asks (for the limit) */
  async function register(body, client) {
    const a = body && body.address;
    if (typeof a !== "string" || !ethers.isAddress(a)) throw new GasStationError("bad_request", "address must be the gas wallet's address");
    const to = ethers.getAddress(a);
    if ((await provider.getCode(to)) !== "0x") throw new GasStationError("bad_request", "A gas wallet is a plain address, not a contract");
    if (o.screen && (await o.screen(to))) throw new GasStationError("refused", "This address cannot be topped up here", 403);
    const w = await wallet(to);
    const balance = await provider.getBalance(to);
    if (w.seeded || balance >= seed) return { address: to, seeded: false, balance: ethers.formatEther(balance), reason: w.seeded ? "already_seeded" : "has_enough" };
    const today = day();
    const used = (await store.get("gas-seeds:" + today)) || { n: 0, clients: {} };
    if (used.n >= seedsPerDay) throw new GasStationError("busy", "No more first top-ups today; try again tomorrow", 429);
    const c = String(client || "unknown").slice(0, 64);
    if ((used.clients[c] || 0) >= seedsPerClient) throw new GasStationError("too_many", "This address has asked enough for today", 429);
    used.n += 1;
    used.clients[c] = (used.clients[c] || 0) + 1;
    await store.set("gas-seeds:" + today, used);
    // marked before sending: a crash in between costs the wallet its seed, never the station a second one
    Object.assign(w, { seeded: true, given: (BigInt(w.given) + seed).toString() });
    await store.set(key(to), w);
    const txHash = await send(to, seed);
    stats.seeds++;
    return { address: to, seeded: true, amount: ethers.formatEther(seed), txHash };
  }

  /** The gas wallets that sent fee-paying payments in a range of blocks: address → how many. */
  async function payers(fromBlock, toBlock) {
    const count = new Map();
    const add = (a) => count.set(a, (count.get(a) || 0) + 1);
    const txFrom = new Map();
    const fromOf = async (hash) => {
      if (!txFrom.has(hash)) txFrom.set(hash, await provider.getTransaction(hash));
      return txFrom.get(hash);
    };
    for (const l of await provider.getLogs({ address: o.splitter, fromBlock, toBlock, topics: [splitterI.getEvent("Paid").topicHash] })) {
      const ev = splitterI.parseLog(l);
      if (!same(ev.args.token, o.token) || !same(ev.args.feeRecipient, o.feeRecipient) || ev.args.feePaid < minFee) continue;
      const tx = await fromOf(l.transactionHash);
      if (tx && same(tx.to, o.splitter)) add(ethers.getAddress(tx.from)); // sent straight to the splitter by a gas wallet
    }
    if (o.subscriptions) {
      for (const l of await provider.getLogs({ address: o.subscriptions, fromBlock, toBlock, topics: [subsI.getEvent("Collected").topicHash] })) {
        const ev = subsI.parseLog(l);
        if (ev.args.feePaid < minFee) continue;
        const tx = await fromOf(l.transactionHash);
        if (!tx || !same(tx.to, o.subscriptions)) continue;
        let plan;
        try {
          plan = subsI.parseTransaction({ data: tx.data }).args[0]; // begin(plan, …) or collect(plan)
        } catch (e) {
          continue;
        }
        if (same(plan.token, o.token) && same(plan.feeRecipient, o.feeRecipient)) add(ethers.getAddress(tx.from));
      }
    }
    return count;
  }

  /** One round: read new fee-paying payments, then top up the wallets that sent them and are running low. */
  async function tick() {
    const head = (await provider.getBlockNumber()) - ((await confirmations()) - 1);
    const st = (await store.get("gas-state")) || { next: o.fromBlock != null ? Number(o.fromBlock) : head, active: [] };
    const out = { read: 0, toppedUp: [], skipped: [] };
    let chunk = 2000;
    while (st.next <= head) {
      const to = Math.min(head, st.next + chunk - 1);
      let found;
      try {
        found = await payers(st.next, to);
      } catch (e) {
        if (chunk === 1) throw e;
        chunk = Math.max(1, Math.floor(chunk / 2)); // the node limits the range
        continue;
      }
      for (const [a, n] of found) {
        const w = await wallet(a);
        w.payments += n;
        await store.set(key(a), w);
        if (!st.active.includes(a)) st.active.push(a);
        out.read += n;
        stats.payments += n;
      }
      st.next = to + 1;
      await store.set("gas-state", st);
    }
    for (const a of st.active) {
      const w = await wallet(a);
      const balance = await provider.getBalance(a);
      if (balance >= low) continue;
      // never more in total than the seed and its payments allow
      const allowed = (w.seeded ? seed : 0n) + BigInt(w.payments) * perPayment - BigInt(w.given);
      const want = target - balance;
      const give = want < allowed ? want : allowed;
      if (give <= 0n) {
        out.skipped.push({ address: a, reason: "budget" });
        continue;
      }
      if (o.screen && (await o.screen(a))) {
        out.skipped.push({ address: a, reason: "refused" });
        continue;
      }
      try {
        w.given = (BigInt(w.given) + give).toString();
        await store.set(key(a), w);
        const txHash = await send(a, give);
        stats.topUps++;
        out.toppedUp.push({ address: a, amount: ethers.formatEther(give), txHash });
      } catch (e) {
        w.given = (BigInt(w.given) - give).toString(); // not sent: give the budget back
        await store.set(key(a), w);
        out.skipped.push({ address: a, reason: e.code || "send_failed" });
        if (e.code === "station_low") break;
      }
    }
    return out;
  }

  function watch(everyMs) {
    let stopped = false;
    let timer = null;
    const round = async () => {
      if (stopped) return;
      await tick().catch((e) => console.error("[gas-station]", e.shortMessage || e.message));
      if (!stopped) timer = setTimeout(round, everyMs || 60000);
    };
    round();
    return () => {
      stopped = true;
      clearTimeout(timer);
    };
  }

  async function status() {
    const a = await address();
    const balance = await provider.getBalance(a);
    return { address: a, chainId: await chain(), balance: ethers.formatEther(balance), low: balance < reserve + target, seeds: stats.seeds, topUps: stats.topUps, payments: stats.payments, sent: ethers.formatEther(stats.sent) };
  }

  async function handler(req, res, next) {
    const out = (status, body) => {
      res.statusCode = status;
      res.setHeader("content-type", "application/json; charset=utf-8");
      res.setHeader("cache-control", "no-store");
      res.setHeader("x-content-type-options", "nosniff");
      res.end(JSON.stringify(body));
    };
    try {
      const path = (req.url || "").split("?")[0];
      if (req.method === "GET" && (path === "/status" || path === "/healthz")) return out(200, await status());
      if (req.method === "POST" && path === "/register") {
        if (limiter.over(req, "gas")) throw new GasStationError("too_many", "Too many requests; try again in a minute", 429);
        let raw = "";
        for await (const c of req) {
          raw += c;
          if (raw.length > 2000) throw new GasStationError("too_large", "Request too large", 413);
        }
        let body;
        try {
          body = JSON.parse(raw || "{}");
        } catch (e) {
          throw new GasStationError("bad_request", "Malformed JSON");
        }
        return out(200, await register(body, limiter.clientOf ? limiter.clientOf(req) : req.socket && req.socket.remoteAddress));
      }
      if (next) return next();
      out(404, { error: { code: "not_found", message: "Not found" } });
    } catch (e) {
      const known = e instanceof GasStationError;
      if (!known) console.error("[gas-station]", e);
      out(known ? e.status : 500, { error: { code: known ? e.code : "server_error", message: known ? e.message : "Server error" } });
    }
  }

  return { register, tick, watch, status, handler, address };
}

module.exports = { createGasStation, GasStationError };
