// The marketplace server: escrow for a site where buyers pay sellers for work not yet delivered (docs/MARKETPLACE.md).
//
// It runs beside your site (in the same Node process, or on its own with `npx yenrail market`) and speaks HTTP, so
// a site in any language uses it: your server makes deals and short-lived sign-ins for your users; your pages let the
// users sign with their own wallets. Money goes from the buyer's wallet into the escrow contract and from there to the
// seller (or back to the buyer). This server holds no tokens and no user keys. It keeps:
//   - which of your users owns which wallet (proved by a signed message), and which version of your terms they agreed to
//   - your deals: who pays whom, how much, the fee and the schedule (the escrow's terms), and what happened on chain
//   - a payment signed ahead by a buyer whose wallet does not hold enough yet (sent when the tokens arrive)
//
//   const market = createMarketplace({ apiKey, escrow, token, chainId, rpcUrl, relayer, store, endpoints, fee, feeRecipient });
//   app.use("/market", market.handler);   // or http.createServer(market.handler)
//   market.start();                        // follows the chain, reminds, settles after the review period, sends webhooks
//
// Your server (Authorization: Bearer <apiKey>):
//   POST /v1/sessions            { userId }                          -> { token, expiresAt } for that user's pages
//   GET  /v1/users/:userId                                           -> the user's wallet and consent
//   POST /v1/deals               { orderId, payerId, payeeId, amount, ... }
//   GET  /v1/deals/:id           GET /v1/deals?orderId=...
//   POST /v1/deals/:id/cancel    before the money is in (the deal is not opened on chain any more by this server)
//   GET  /v1/events              POST /v1/events/:id/resend
// Your users' pages (Authorization: Bearer <session token>; sdk: Yenrail.market / Yenrail.marketPanel):
//   GET  /config                 chain, token, escrow, terms to agree to (no sign-in)
//   GET  /me                     POST /me/wallet/challenge   POST /me/wallet { signature, consent }   POST /me/consent
//   GET  /me/deals/:id           the deal as this user sees it, with what they may do now
//   POST /me/deals/:id/prepare   { step: "offer" | "pay" | "cancel" }  -> typed data to sign (and a hint for the passkey wallet)
//   POST /me/deals/:id/offer     { signature }               the seller agrees to the terms (no gas)
//   POST /me/deals/:id/pay       { validBefore, signature }  the buyer pays (no gas); reserved if the wallet is short
//   DELETE /me/deals/:id/reservation  { signature }        the buyer's cancellation (step "cancel"), sent on chain: the signature is void
//   POST /me/relay               { to, data }                a signed step on an open deal (deliver, release, ...)
"use strict";
const crypto = require("node:crypto");
const { ethers } = require("ethers");
const Yenrail = require("../sdk/yenrail.js");
const { createRelay, payerDays } = require("./relay.cjs");
const { createWatcher } = require("./watcher.cjs");
const { createEventLog } = require("./events.cjs");
const { memoryKv } = require("./kv.cjs");
const S = require("./shop-api.cjs");

class MarketError extends Error {
  constructor(code, message, status = 400) {
    super(message);
    this.name = "MarketError";
    this.code = code;
    this.status = status;
  }
}

const DAY = 86400;
const ZERO = ethers.ZeroAddress;
const TERMS_T = [
  { name: "payee", type: "address" }, { name: "amount", type: "uint256" }, { name: "feeRecipient", type: "address" },
  { name: "fee", type: "uint256" }, { name: "deliverWithin", type: "uint32" }, { name: "reviewPeriod", type: "uint32" },
  { name: "revisionPeriod", type: "uint32" }, { name: "rejects", type: "uint8" }, { name: "ref", type: "bytes32" },
];
const OFFER_TYPES = { Offer: [{ name: "payer", type: "address" }, { name: "terms", type: "Terms" }, { name: "offerDeadline", type: "uint256" }], Terms: TERMS_T };
const AUTH_TYPES = { ReceiveWithAuthorization: [
  { name: "from", type: "address" }, { name: "to", type: "address" }, { name: "value", type: "uint256" },
  { name: "validAfter", type: "uint256" }, { name: "validBefore", type: "uint256" }, { name: "nonce", type: "bytes32" },
] };
const EIP712_DOMAIN = [{ name: "name", type: "string" }, { name: "version", type: "string" }, { name: "chainId", type: "uint256" }, { name: "verifyingContract", type: "address" }];
const ESCROW_I = new ethers.Interface([
  "function openWithSignatures(address payer,(address payee,uint256 amount,address feeRecipient,uint256 fee,uint32 deliverWithin,uint32 reviewPeriod,uint32 revisionPeriod,uint8 rejects,bytes32 ref) t,uint256 offerDeadline,bytes offerSig,uint256 validAfter,uint256 validBefore,(uint8 v,bytes32 r,bytes32 s) authSig)",
]);
const TOKEN_I = new ethers.Interface(["function balanceOf(address) view returns (uint256)", "function authorizationState(address,bytes32) view returns (bool)", "function cancelAuthorization(address authorizer,bytes32 nonce,uint8 v,bytes32 r,bytes32 s)"]);
const CANCEL_TYPES = { CancelAuthorization: [{ name: "authorizer", type: "address" }, { name: "nonce", type: "bytes32" }] };
// before the money is in / on chain / finished
const PRE = ["awaiting_offer", "offered", "reserved", "opening"];
const OPEN = ["funded", "delivered"];
const ENDED = ["closed", "expired", "cancelled"];
const ID_RE = /^md_[0-9a-f]{24}$/;
const USER_RE = /^[\w.:@-]{1,128}$/;
const ORDER_RE = /^[\w.:#/@-]{1,128}$/;

/**
 * @param {object} o
 * @param {string|string[]} o.apiKey your server's key (16 characters or more; a list while you change it)
 * @param {string} o.escrow the ServiceEscrow contract
 * @param {string} o.token the token (EIP-3009). JPYC: { name: "JPY Coin", version: "1", decimals: 18 } (the default)
 * @param {number} o.chainId
 * @param {import('ethers').Signer} o.relayer the gas wallet (holds gas money only), connected to a provider
 * @param {string} [o.rpcUrl] read-only node for the sdk (or o.eip1193)
 * @param {object} [o.eip1193] an EIP-1193 provider for reads, instead of rpcUrl
 * @param {{get,set,del?,list?}} [o.store] where records live (server/kv-sqlite.cjs or kv-postgres.cjs in production). Default: memory
 * @param {(amount:bigint)=>bigint} [o.fee] your fee for a deal of this price (token units), out of what the payee receives. Default: none
 * @param {(amount:bigint)=>bigint} [o.buyerFee] your fee charged to the payer on top of the price (token units). Default: none
 * @param {string} [o.feeRecipient] where fees go (needed when there is a fee)
 * @param {{version:string, items:string[]}} [o.consent] what a user agrees to before using the escrow. A new version stops everyone until they agree again
 * @param {(userId:string, role:'payer'|'payee')=>Promise<boolean>|boolean} [o.eligible] your own checks (identity, age, residence, not suspended)
 * @param {(address:string)=>Promise<boolean>} [o.sanctions] true if the address is on a sanctions list
 * @param {{url:string,secret:string}[]} [o.endpoints] webhooks (signed like the shop's: docs/API.md)
 * @param {number} [o.reserveDays] how long a buyer's payment signed ahead stays usable (default 3; 0 turns reservations off)
 * @param {number} [o.walletChangeHours] a changed wallet takes effect after this long (default 72), never while a deal is open
 * @param {object} [o.defaults] { deliverDays: 14, reviewDays: 7, revisionDays: 7, rejects: 2, offerDays: 7 }
 * @param {object} [o.limits] passed to the relay: { perUserPerDay, userOpenMax, globalOpenMax, maxPayerDays (default 60; null for none), minRelayerBalance }
 * @param {string} [o.walletUrl] a passkey wallet (wallet/ in this package) for users with no wallet app
 * @param {string} [o.publicRpcUrl] a node the users' pages may read through (given to the pages in /config)
 * @param {string[]} [o.allowedOrigins] origins of your pages, when they are not on this server's origin (CORS)
 * @param {string} [o.appName] shown in the message a user signs to register a wallet
 * @param {number} [o.fromBlock] the escrow's deployment block
 * @param {number} [o.confirmations] blocks to wait before trusting an event (default 2)
 * @param {string} [o.ledgerPath] the relay's ledger file
 * @param {()=>number} [o.now] the clock, in ms (tests)
 */
function createMarketplace(o) {
  for (const k of ["escrow", "token", "relayer"]) if (!o[k]) throw new MarketError("bad_config", `${k} is required`);
  if (!o.chainId) throw new MarketError("bad_config", "chainId is required");
  const keys = [].concat(o.apiKey || []);
  if (!keys.length || keys.some((k) => typeof k !== "string" || k.length < 16)) throw new MarketError("bad_config", "apiKey must be a string of at least 16 characters");
  if (!o.rpcUrl && !o.eip1193) throw new MarketError("bad_config", "rpcUrl (or eip1193) is required");
  const store = o.store || memoryKv();
  const now = o.now || Date.now;
  const sec = () => Math.floor(now() / 1000);
  const DEC = o.decimals ?? 18;
  const tokenName = o.tokenName || "JPY Coin";
  const tokenVersion = o.tokenVersion || "1";
  const chainId = Number(o.chainId);
  const escrow = ethers.getAddress(o.escrow);
  const token = ethers.getAddress(o.token);
  const reserveDays = o.reserveDays ?? 3;
  // The longest the payer alone can keep the payee waiting after a delivery. 60 days by default: Japan's Freelance Act
  // fixes payment within 60 days of receiving the work. limits: { maxPayerDays: null } turns it off.
  const maxPayerDays = o.limits && o.limits.maxPayerDays !== undefined ? o.limits.maxPayerDays : 60;
  const walletChangeMs = (o.walletChangeHours ?? 72) * 3600000;
  const defaults = Object.assign({ deliverDays: 14, reviewDays: 7, revisionDays: 7, rejects: 2, offerDays: 7 }, o.defaults || {});
  const feeRecipient = o.feeRecipient ? ethers.getAddress(o.feeRecipient) : null;
  const escrowDomain = { name: "ServiceEscrow", version: "1", chainId, verifyingContract: escrow };
  const tokenDomain = { name: tokenName, version: tokenVersion, chainId, verifyingContract: token };
  const provider = o.relayer.provider;
  const tokenRead = new ethers.Contract(token, TOKEN_I, provider);
  const reader = Yenrail({ contract: escrow, token, tokenName, tokenVersion, decimals: DEC, chainId, provider: o.eip1193 || Yenrail.httpProvider(o.rpcUrl), fromBlock: o.fromBlock });
  // the project's fee, fixed in the escrow at deployment: added to the site's own fee on every deal (an escrow from
  // before it existed answers nothing: no project fee)
  let projectFeeP = null;
  const projectFee = () =>
    projectFeeP ||
    (projectFeeP = new ethers.Contract(escrow, ["function projectFee() view returns (uint256)"], o.relayer.provider)
      .projectFee()
      .then((v) => BigInt(v), (e) => (/BAD_DATA|could not decode|execution reverted|CALL_EXCEPTION/i.test(String(e && (e.code || e.message))) ? 0n : Promise.reject(e)))
      .catch((e) => {
        projectFeeP = null;
        throw e;
      }));
  const units = (raw) => ethers.formatUnits(BigInt(raw), DEC);
  const norm = (dec) => units(ethers.parseUnits(String(dec), DEC)); // "9899" from the chain reader -> "9899.0", like every other amount
  const parse = (v, what) => {
    try {
      const x = ethers.parseUnits(String(v), DEC);
      if (x <= 0n) throw new Error("not positive");
      return x;
    } catch (e) {
      throw new MarketError("bad_request", `${what} must be a positive amount`);
    }
  };

  // ---- sign-ins for your users' pages: a short-lived token your server asks for (like an ephemeral key) ----
  const sessionKey = crypto.createHmac("sha256", keys[0]).update("yenrail marketplace session").digest();
  const b64 = (b) => Buffer.from(b).toString("base64url");
  function mintSession(userId, minutes = 30) {
    const exp = sec() + Math.round(minutes * 60);
    const body = b64(JSON.stringify({ u: userId, exp }));
    return { token: body + "." + b64(crypto.createHmac("sha256", sessionKey).update(body).digest()), expiresAt: new Date(exp * 1000).toISOString() };
  }
  function sessionUser(req) {
    const m = String((req.headers && req.headers.authorization) || "").match(/^Bearer ([\w-]+)\.([\w-]+)$/);
    if (!m) return null;
    const want = crypto.createHmac("sha256", sessionKey).update(m[1]).digest();
    const got = Buffer.from(m[2], "base64url");
    if (got.length !== want.length || !crypto.timingSafeEqual(got, want)) return null;
    try {
      const p = JSON.parse(Buffer.from(m[1], "base64url").toString());
      return p.exp > sec() && USER_RE.test(p.u) ? p.u : null;
    } catch (e) {
      return null;
    }
  }
  const keyDigests = keys.map((k) => crypto.createHash("sha256").update(k).digest());
  function isServer(req) {
    const m = String((req.headers && req.headers.authorization) || "").match(/^Bearer (.+)$/);
    if (!m) return false;
    const d = crypto.createHash("sha256").update(m[1]).digest();
    return keyDigests.some((k) => crypto.timingSafeEqual(d, k));
  }

  // ---- wallets ----
  const walletCache = new Map(); // userId -> address (the relay asks synchronously)
  async function walletRec(userId) {
    const w = await store.get("mw:" + userId);
    if (!w) return null;
    // a change waits, and never takes effect while a deal of this user is not finished
    if (w.pending && now() >= w.pending.effectiveAt && !(await hasOpenDeals(userId))) {
      if (w.address) await store.del?.("mwa:" + w.address.toLowerCase());
      w.address = w.pending.address;
      if (w.pending.receiveXpub !== w.receiveXpub) Object.assign(w, { receiveXpub: w.pending.receiveXpub || null, receiveNext: 0 });
      w.pending = null;
      await store.set("mw:" + userId, w);
      await store.set("mwa:" + w.address.toLowerCase(), { userId });
    }
    if (w.address) walletCache.set(userId, w.address);
    return w;
  }
  const consentCurrent = (w) => !o.consent || (!!w && w.consentVersion === o.consent.version);
  async function usableWallet(userId) {
    const w = await walletRec(userId);
    if (!w || !w.address) throw new MarketError("no_wallet", "This user has not registered a wallet", 409);
    if (!consentCurrent(w)) throw new MarketError("consent_required", "This user has not agreed to the current terms", 409);
    return w.address;
  }
  async function userOfAddress(address) {
    const r = await store.get("mwa:" + String(address).toLowerCase());
    return r ? r.userId : null;
  }
  const registerMessage = (userId, code, receiveXpub) =>
    `${o.appName || "Yenrail"}: register this wallet for account ${userId}\n\nThis signature moves no money and costs no gas.\ncode: ${code}` +
    (receiveXpub ? `\nreceiving key: ${receiveXpub}` : "");
  // A receiving key (an extended public key, from the passkey wallet) gives the payee a new address for every deal, so
  // on chain their deals are not linked to each other or to their registered wallet. Only the payee's wallet can
  // derive the keys; this server only derives addresses.
  function readXpub(v) {
    if (v == null || v === "") return null;
    let node;
    try {
      node = ethers.HDNodeWallet.fromExtendedKey(String(v));
    } catch (e) {
      throw new MarketError("bad_request", "receiveXpub is not an extended public key");
    }
    if (node.privateKey) throw new MarketError("bad_request", "receiveXpub must be a public key (never send a private one)");
    return node.extendedKey;
  }
  const receiveAddress = (xpub, index) => ethers.HDNodeWallet.fromExtendedKey(xpub).deriveChild(index).address;
  /** Is this address the user's: the registered wallet, or a receiving address given to them for a deal. */
  async function owns(userId, address) {
    if (!userId || !address) return false;
    if (String(walletCache.get(userId) || "").toLowerCase() === String(address).toLowerCase()) return true;
    const r = await store.get("mwa:" + String(address).toLowerCase());
    return !!r && r.userId === userId;
  }

  // ---- deals ----
  const dealKey = (id) => "md:" + id;
  async function getDeal(id) {
    if (!ID_RE.test(String(id))) return null;
    return store.get(dealKey(id));
  }
  async function putDeal(d) {
    d.updatedAt = now();
    await store.set(dealKey(d.id), d);
    return d;
  }
  async function userDeals(userId) {
    const r = (await store.get("mdu:" + userId)) || { ids: [] };
    return r.ids;
  }
  async function hasOpenDeals(userId) {
    for (const id of await userDeals(userId)) {
      const d = await getDeal(id);
      if (d && !ENDED.includes(d.status)) return true;
    }
    return false;
  }
  const termsOf = (d) => ({ payee: d.payee, amount: BigInt(d.amountRaw), feeRecipient: d.feeRecipient, fee: BigInt(d.feeRaw), deliverWithin: d.deliverWithin, reviewPeriod: d.reviewPeriod, revisionPeriod: d.revisionPeriod, rejects: d.rejects, ref: d.ref });
  const offerMessage = (d) => ({ payer: d.payer, terms: termsOf(d), offerDeadline: d.offerDeadline });
  const offerDigest = (d) => ethers.TypedDataEncoder.hash(escrowDomain, OFFER_TYPES, offerMessage(d));
  const plain = (x) => JSON.parse(JSON.stringify(x, (k, v) => (typeof v === "bigint" ? v.toString() : v)));
  const typed = (domain, types, primaryType, message) => plain({ domain, types: Object.assign({ EIP712Domain: EIP712_DOMAIN }, types), primaryType, message });
  const iso = (ms) => (ms ? new Date(ms).toISOString() : null);
  const isoSec = (s) => (s ? new Date(Number(s) * 1000).toISOString() : null);

  /** What your server sees. */
  function present(d) {
    return {
      object: "deal", id: d.id, orderId: d.orderId, status: d.status, payerId: d.payerId, payeeId: d.payeeId, payer: d.payer, payee: d.payee,
      amount: units(d.amountRaw), fee: units(d.feeRaw), projectFee: units(d.projectFeeRaw || "0"), currency: o.symbol || "JPYC", feeRecipient: d.feeRecipient,
      // amount = what the payer pays = price + buyerFee; the payee receives amount - fee (when the deal is paid out in full)
      price: units(d.priceRaw || d.amountRaw), buyerFee: units(d.buyerFeeRaw || "0"), sellerFee: units(BigInt(d.feeRaw) - BigInt(d.buyerFeeRaw || "0")), payeeReceives: units(BigInt(d.amountRaw) - BigInt(d.feeRaw)),
      deliverDays: d.deliverWithin / DAY, reviewDays: d.reviewPeriod / DAY, revisionDays: d.revisionPeriod / DAY, rejects: d.rejects,
      offerDeadline: isoSec(d.offerDeadline), chainDealId: d.chainDealId || null, ref: d.ref,
      deliverBy: isoSec(d.deliverBy), deliveredAt: isoSec(d.deliveredAt), reviewEndsAt: isoSec(d.reviewEndsAt), rejectsLeft: d.rejectsLeft ?? null, disputed: !!d.disputed,
      reservedUntil: d.status === "reserved" && d.reservation ? isoSec(d.reservation.validBefore) : null,
      closed: d.closed ? { reason: d.closed.reason, toPayee: norm(d.closed.toPayee), toPayer: norm(d.closed.toPayer), fee: norm(d.closed.fee), txHash: d.closed.tx } : null,
      openedTx: d.openedTx || null, metadata: d.metadata || {}, createdAt: iso(d.createdAt), updatedAt: iso(d.updatedAt),
    };
  }
  // ---- webhooks ----
  const hooks = createEventLog({ store, endpoints: o.endpoints || [], now, log: o.log });
  const event = (type, key, data) => ({ object: "event", id: S.eventId(type, key), type, createdAt: new Date(now()).toISOString(), data });
  const emit = (type, key, d, extra) => hooks.emit(event(type, key, Object.assign({ deal: present(d) }, extra || {}))).catch((e) => console.error("[market] event", type, e.message));

  // ---- the relay: sends what users signed, refuses what does not match a deal here ----
  let watcher = null;
  const relay = createRelay({
    signer: o.relayer,
    escrow,
    token,
    decimals: DEC,
    wallets: (userId) => walletCache.get(userId) || null,
    owns,
    expectedOffer: async (userId, payer, t) => {
      const r = await store.get("mdr:" + String(t.ref).toLowerCase());
      const d = r && (await getDeal(r.id));
      if (!d || d.payerId !== userId || d.payer.toLowerCase() !== payer.toLowerCase()) return null;
      if (!["offered", "reserved", "opening"].includes(d.status)) return null;
      return termsOf(d);
    },
    sanctions: o.sanctions,
    eligible: async (address, role) => {
      const userId = await userOfAddress(address);
      if (!userId) return false;
      const w = await walletRec(userId);
      if (!consentCurrent(w)) return false;
      return o.eligible ? !!(await o.eligible(userId, role)) : true;
    },
    openTotal: () => (watcher ? watcher.openTotal() : 0n),
    userOpenTotal: (userId) => (watcher && walletCache.get(userId) ? watcher.userOpenTotal(walletCache.get(userId)) : 0n),
    limits: Object.assign({}, o.limits || {}, { maxPayerDays }),
    ledgerPath: o.ledgerPath,
  });

  async function createDeal(b) {
    const orderId = String(b.orderId || "");
    if (!ORDER_RE.test(orderId)) throw new MarketError("bad_request", "orderId: 1 to 128 letters, digits or . : # / @ - _");
    const payerId = String(b.payerId || "");
    const payeeId = String(b.payeeId || "");
    if (!USER_RE.test(payerId) || !USER_RE.test(payeeId)) throw new MarketError("bad_request", "payerId and payeeId are your users' ids");
    if (payerId === payeeId) throw new MarketError("bad_request", "The payer and the payee must differ");
    const same = await store.get("mdo:" + orderId);
    if (same) {
      const d = await getDeal(same.id);
      if (d && !["expired", "cancelled"].includes(d.status)) {
        // a retry of the same request (after a timeout) gets the same deal; a different one is refused
        const again = d.payerId === payerId && d.payeeId === payeeId && BigInt(d.priceRaw || d.amountRaw) === parse(b.amount, "amount");
        if (again) return Object.assign(d, { _existing: true });
        throw new MarketError("order_exists", `Order ${orderId} already has deal ${d.id} with other terms`, 409);
      }
    }
    const payer = await usableWallet(payerId);
    const payeeMain = await usableWallet(payeeId);
    if (payer.toLowerCase() === payeeMain.toLowerCase()) throw new MarketError("bad_request", "The payer and the payee use the same wallet");
    for (const [u, role] of [[payerId, "payer"], [payeeId, "payee"]]) if (o.eligible && !(await o.eligible(u, role))) throw new MarketError("not_eligible", `The ${role} may not use the escrow`, 403);
    // amount is the price. The site's fee comes out of what the payee receives (fee); a buyer fee is added on top and
    // paid by the payer (the escrow holds price + buyerFee). Either can be set per deal, or follows the site's rule.
    const price = parse(b.amount, "amount");
    const feeOf = (k, rule) => (b[k] != null ? (String(b[k]) === "0" ? 0n : parse(b[k], k)) : rule ? BigInt(rule(price)) : 0n);
    const sellerFee = feeOf("fee", o.fee);
    const buyerFee = feeOf("buyerFee", o.buyerFee);
    if (sellerFee < 0n || buyerFee < 0n) throw new MarketError("bad_request", "A fee cannot be negative");
    const amount = price + buyerFee;
    const siteFee = sellerFee + buyerFee;
    const fee = siteFee + (await projectFee());
    // refused, never lowered quietly: the payee must receive something
    if (fee >= amount) throw new MarketError("fee_too_high", `The fees (${units(fee - buyerFee)} out of the price ${units(price)}) leave the payee nothing: raise the amount or lower the fee`);
    if (siteFee > 0n && !feeRecipient) throw new MarketError("bad_config", "feeRecipient is not set", 500);
    const days = (k, min, max) => {
      const v = b[k] == null ? defaults[k] : Number(b[k]);
      if (!Number.isInteger(v) || v < min || v > max) throw new MarketError("bad_request", `${k} must be a whole number from ${min} to ${max}`);
      return v;
    };
    const id = "md_" + crypto.randomBytes(12).toString("hex");
    // with a receiving key, the payee gets the next unused address of it (two deals made at the very same moment may
    // share one: that links only those two, and the money is still the payee's)
    let payee = payeeMain;
    let payeeIndex = null;
    const pw = await walletRec(payeeId);
    if (pw.receiveXpub) {
      payeeIndex = pw.receiveNext || 0;
      payee = receiveAddress(pw.receiveXpub, payeeIndex);
      pw.receiveNext = payeeIndex + 1;
      await store.set("mw:" + payeeId, pw);
      await store.set("mwa:" + payee.toLowerCase(), { userId: payeeId, receiving: true });
    }
    const d = {
      id, orderId, payerId, payeeId, payer, payee, payeeIndex, amountRaw: amount.toString(), priceRaw: price.toString(), buyerFeeRaw: buyerFee.toString(), feeRaw: fee.toString(), projectFeeRaw: (fee - siteFee).toString(), feeRecipient: siteFee > 0n ? feeRecipient : ZERO,
      deliverWithin: days("deliverDays", 1, 365) * DAY, reviewPeriod: days("reviewDays", 1, 30) * DAY, revisionPeriod: days("revisionDays", 1, 60) * DAY,
      rejects: days("rejects", 0, 5), ref: Yenrail.refOf(id).toLowerCase(), offerDeadline: sec() + days("offerDays", 1, 30) * DAY,
      status: "awaiting_offer", metadata: b.metadata && typeof b.metadata === "object" ? plain(b.metadata) : {}, createdAt: now(),
    };
    if (JSON.stringify(d.metadata).length > 2000) throw new MarketError("bad_request", "metadata is limited to 2000 characters");
    // refused here, before anyone signs, instead of at the relay after both have
    if (maxPayerDays != null && payerDays(d) > maxPayerDays) throw new MarketError("bad_request", `These terms let the payer hold the payment ${payerDays(d)} days after a delivery (reviewDays x (rejects + 1) + 14); the limit is ${maxPayerDays} (limits.maxPayerDays)`);
    await putDeal(d);
    await store.set("mdo:" + orderId, { id });
    await store.set("mdr:" + d.ref, { id });
    for (const u of [payerId, payeeId]) {
      const ids = await userDeals(u);
      await store.set("mdu:" + u, { ids: [...ids, id].slice(-500) });
    }
    return d;
  }

  /** What a user sees, with what they may do now. */
  async function viewFor(d, userId) {
    const role = userId === d.payerId ? "payer" : userId === d.payeeId ? "payee" : null;
    if (!role) throw new MarketError("not_found", "No such deal", 404);
    const v = Object.assign(present(d), { role, chainId, escrow, token, actions: [] });
    if (role === "payee" && d.payeeIndex != null) v.receiveIndex = d.payeeIndex; // which of the payee's receiving addresses this deal uses
    delete v.metadata;
    const t = sec();
    if (d.status === "awaiting_offer" && role === "payee" && t <= d.offerDeadline) v.actions.push("offer");
    if (d.status === "offered" && role === "payer" && t <= d.offerDeadline) v.actions.push("pay");
    if (d.status === "reserved" && role === "payer") v.actions.push("cancelReservation");
    if (OPEN.includes(d.status) && d.chainDealId) {
      try {
        const s = await reader.state(d.chainDealId, role === "payer" ? d.payer : d.payee);
        v.actions = s.actions;
        v.hasProposal = s.hasProposal;
        if (s.deal && s.deal.splitPayeeAmount != null) v.splitPayeeAmount = s.deal.splitPayeeAmount;
      } catch (e) {
        v.stateError = "The chain could not be read just now";
      }
    }
    return v;
  }

  async function prepare(d, userId, step) {
    if (step === "offer") {
      if (userId !== d.payeeId || d.status !== "awaiting_offer") throw new MarketError("not_allowed", "Only the payee agrees, once, before the payment", 409);
      if (sec() > d.offerDeadline) throw new MarketError("expired", "The time to agree has passed", 409);
      return { typedData: typed(escrowDomain, OFFER_TYPES, "Offer", offerMessage(d)), hint: d.payeeIndex == null ? undefined : { receiveIndex: d.payeeIndex } };
    }
    if (step === "pay") {
      if (userId !== d.payerId || !["offered", "reserved"].includes(d.status)) throw new MarketError("not_allowed", "Only the payer pays, after the payee agreed", 409);
      const t = sec();
      if (t > d.offerDeadline) throw new MarketError("expired", "The offer has expired", 409);
      // signed ahead: valid for reserveDays, so it still works when the tokens arrive later; never past the offer
      const validBefore = Math.min(d.offerDeadline, t + (reserveDays > 0 ? reserveDays * DAY : 3600));
      const message = { from: d.payer, to: escrow, value: BigInt(d.amountRaw), validAfter: 0, validBefore, nonce: offerDigest(d) };
      return { typedData: typed(tokenDomain, AUTH_TYPES, "ReceiveWithAuthorization", message), validBefore, hint: plain({ kind: "escrow", offer: offerMessage(d) }) };
    }
    if (step === "cancel") {
      // a reservation is cancelled on chain: the buyer signs the token's own cancellation of the payment signature,
      // so it can never be used after this, by this server or anyone holding a copy
      if (userId !== d.payerId || d.status !== "reserved") throw new MarketError("not_allowed", "There is no reservation to cancel", 409);
      return { typedData: typed(tokenDomain, CANCEL_TYPES, "CancelAuthorization", { authorizer: d.payer, nonce: offerDigest(d) }) };
    }
    throw new MarketError("bad_request", "step must be offer, pay or cancel");
  }

  async function submitOffer(d, userId, signature) {
    if (userId !== d.payeeId || d.status !== "awaiting_offer") throw new MarketError("not_allowed", "Only the payee agrees, once, before the payment", 409);
    if (sec() > d.offerDeadline) throw new MarketError("expired", "The time to agree has passed", 409);
    const main = await usableWallet(d.payeeId);
    if (d.payeeIndex == null && main.toLowerCase() !== d.payee.toLowerCase()) throw new MarketError("wallet_changed", "The payee's wallet changed; make a new deal", 409);
    let who;
    try {
      who = ethers.recoverAddress(offerDigest(d), signature);
    } catch (e) {
      throw new MarketError("bad_signature", "The signature could not be read");
    }
    if (who.toLowerCase() !== d.payee.toLowerCase()) throw new MarketError("bad_signature", "Not signed by the payee's wallet");
    d.offerSig = ethers.Signature.from(signature).serialized;
    d.status = "offered";
    await putDeal(d);
    await emit("deal.offered", d.id, d);
    return d;
  }

  const SHORT_RE = /balance|exceeds|insufficient|0xe450d38c/i;
  async function sendOpen(d, p) {
    const sig = ethers.Signature.from(p.signature);
    const data = ESCROW_I.encodeFunctionData("openWithSignatures", [d.payer, termsOf(d), d.offerDeadline, d.offerSig, 0, p.validBefore, { v: sig.v, r: sig.r, s: sig.s }]);
    await usableWallet(d.payerId); // fills the relay's cache
    return relay.send({ to: escrow, data }, { userId: d.payerId });
  }

  async function submitPay(d, userId, body) {
    if (userId !== d.payerId || !["offered", "reserved"].includes(d.status)) throw new MarketError("not_allowed", "Only the payer pays, after the payee agreed", 409);
    const t = sec();
    const validBefore = Number(body.validBefore);
    if (!Number.isInteger(validBefore) || validBefore <= t + 60) throw new MarketError("expired", "The payment signature has expired", 409);
    if (validBefore > Math.min(d.offerDeadline, t + (reserveDays > 0 ? reserveDays * DAY : 3600) + 300)) throw new MarketError("bad_request", "The payment signature is valid for too long");
    if ((await usableWallet(d.payerId)).toLowerCase() !== d.payer.toLowerCase()) throw new MarketError("wallet_changed", "The payer's wallet changed; make a new deal", 409);
    const message = { from: d.payer, to: escrow, value: BigInt(d.amountRaw), validAfter: 0, validBefore, nonce: offerDigest(d) };
    let who;
    try {
      who = ethers.recoverAddress(ethers.TypedDataEncoder.hash(tokenDomain, AUTH_TYPES, message), body.signature);
    } catch (e) {
      throw new MarketError("bad_signature", "The signature could not be read");
    }
    if (who.toLowerCase() !== d.payer.toLowerCase()) throw new MarketError("bad_signature", "Not signed by the payer's wallet");
    const p = { validBefore, signature: ethers.Signature.from(body.signature).serialized };
    const balance = await tokenRead.balanceOf(d.payer);
    if (balance < BigInt(d.amountRaw)) {
      if (reserveDays <= 0) throw new MarketError("insufficient_balance", "The wallet does not hold enough yet", 409);
      d.status = "reserved";
      d.reservation = p;
      await putDeal(d);
      await emit("deal.reserved", d.id + ":" + validBefore, d);
      return { reserved: true, deal: d };
    }
    // one send at a time per deal: the state is written before the send, and put back if it fails
    const before = d.status;
    d.status = "opening";
    d.openingAt = now();
    d.reservation = null;
    await putDeal(d);
    try {
      const r = await sendOpen(d, p);
      d.openedTx = r.txHash;
      await putDeal(d);
      return { reserved: false, txHash: r.txHash, deal: d };
    } catch (e) {
      const short = SHORT_RE.test(String(e.message)) || SHORT_RE.test(String(e.cause && e.cause.message));
      if (short && reserveDays > 0) {
        d.status = "reserved";
        d.reservation = p;
        await putDeal(d);
        await emit("deal.reserved", d.id + ":" + validBefore, d);
        return { reserved: true, deal: d };
      }
      d.status = before === "reserved" ? "offered" : before;
      await putDeal(d);
      throw new MarketError(e.code || "relay_failed", e.message, 409);
    }
  }

  async function cancelReservation(d, userId, signature) {
    if (userId !== d.payerId || d.status !== "reserved") throw new MarketError("not_allowed", "There is no reservation to cancel", 409);
    const nonce = offerDigest(d);
    let who;
    try {
      who = ethers.recoverAddress(ethers.TypedDataEncoder.hash(tokenDomain, CANCEL_TYPES, { authorizer: d.payer, nonce }), signature);
    } catch (e) {
      throw new MarketError("bad_signature", "Sign the cancellation in your wallet (step: cancel)");
    }
    if (who.toLowerCase() !== d.payer.toLowerCase()) throw new MarketError("bad_signature", "Not signed by the payer's wallet");
    const sig = ethers.Signature.from(signature);
    await usableWallet(d.payerId);
    let txHash;
    try {
      ({ txHash } = await relay.send({ to: token, data: TOKEN_I.encodeFunctionData("cancelAuthorization", [d.payer, nonce, sig.v, sig.r, sig.s]) }, { userId }));
    } catch (e) {
      throw new MarketError(e.code || "relay_failed", e.message, 409);
    }
    // the payment signature is void on chain, and this offer can only be paid with it: the deal ends here
    // (the site makes a new deal if the buyer wants to pay later)
    d.status = "cancelled";
    d.reservation = null;
    d.cancelledTx = txHash;
    await putDeal(d);
    await emit("deal.reservation_cancelled", d.id, d, { txHash });
    return { deal: d, txHash };
  }

  async function cancelDeal(d) {
    if (!PRE.includes(d.status) || d.status === "opening") throw new MarketError("not_allowed", "Only a deal the money is not in yet can be cancelled", 409);
    d.status = "cancelled";
    d.reservation = null;
    await putDeal(d);
    await emit("deal.cancelled", d.id, d);
    return d;
  }

  // ---- following the chain ----
  async function dealOfRef(ref) {
    const r = await store.get("mdr:" + String(ref).toLowerCase());
    return r ? getDeal(r.id) : null;
  }
  async function dealOfChainId(id) {
    const r = await store.get("mdc:" + String(id));
    return r ? getDeal(r.id) : null;
  }
  // A deal on the contract is this deal only if the two signatures over this server's terms opened it. The contract
  // lets anyone open a deal with any reference and any terms (open(), or signatures over other terms), so a matching
  // reference proves nothing: without this check, 1 token sent with a deal's reference showed that deal as funded.
  const escrowRead = new ethers.Contract(escrow, ["function offerUsed(bytes32) view returns (bool)"], provider);
  const eq = (x, y) => String(x).toLowerCase() === String(y).toLowerCase();
  async function opensThisDeal(d, e) {
    if (!e.bySignatures || !d.offerDeadline || !eq(e.payer, d.payer) || !eq(e.payee, d.payee) || !eq(e.feeRecipient, d.feeRecipient)) return false;
    if (ethers.parseUnits(e.amount, DEC) !== BigInt(d.amountRaw) || ethers.parseUnits(e.fee, DEC) !== BigInt(d.feeRaw)) return false;
    const digest = offerDigest(d); // binds the payer, every term and the offer's deadline
    return escrowRead.offerUsed(digest).catch(() => escrowRead.offerUsed(digest));
  }
  const evKey = (e) => e.txHash + ":" + e.logIndex;
  async function onEvent(e) {
    const d = e.type === "Opened" ? await dealOfRef(e.ref) : await dealOfChainId(e.dealId);
    if (!d) return; // a deal made elsewhere on the same contract
    if (e.type === "Opened") {
      if (d.chainDealId || !(await opensThisDeal(d, e))) return; // the same reference on someone else's deal
      d.chainDealId = String(e.dealId);
      d.status = "funded";
      d.reservation = null;
      d.openedTx = e.txHash;
      await store.set("mdc:" + d.chainDealId, { id: d.id });
      await putDeal(d);
      return emit("deal.funded", evKey(e), d);
    }
    if (e.type === "Schedule") {
      Object.assign(d, { deliverBy: e.deliverBy, reviewEndsAt: e.reviewEndsAt, rejectsLeft: e.rejectsLeft });
      return putDeal(d);
    }
    if (e.type === "Acted") {
      const map = { deliver: "deal.delivered", reject: "deal.rejected", dispute: "deal.disputed", extend: "deal.extended", proposeSplit: "deal.split_proposed" };
      if (e.act === "deliver") Object.assign(d, { status: "delivered", deliveredAt: (await provider.getBlock(e.blockNumber)).timestamp });
      if (e.act === "reject") d.status = "funded";
      if (e.act === "dispute") d.disputed = true;
      await putDeal(d);
      return map[e.act] ? emit(map[e.act], evKey(e), d, { actor: e.actor }) : undefined;
    }
    if (e.type === "Closed") {
      d.status = "closed";
      d.closed = { reason: e.reason, toPayee: e.toPayee, toPayer: e.toPayer, fee: e.fee, tx: e.txHash };
      await putDeal(d);
      return emit("deal.closed", evKey(e), d);
    }
    if (e.type === "PayoutDeferred") return emit("deal.payout_deferred", evKey(e), d, { recipient: e.recipient, amount: e.amount });
  }

  /** Reminders before a deadline go to your server as webhooks (you tell the user). Settling waits until both were answered. */
  async function notify(n) {
    const d = await dealOfChainId(n.dealId);
    if (!d) return false;
    const ev = event("deal.reminder", `${n.dealId}:${n.kind}:${n.dueAt}:${n.daysBefore}`, { deal: present(d), kind: n.kind, to: n.to, userId: n.to === "payer" ? d.payerId : d.payeeId, dueAt: isoSec(n.dueAt), daysBefore: n.daysBefore });
    const res = await hooks.emit(ev);
    if (res.length) return res.some((r) => r.ok);
    const rec = await store.get(ev.id); // sent before (this reminder was already emitted)
    return !!(rec && rec.deliveries && rec.deliveries.some((x) => x.state === "delivered"));
  }

  async function openReserved() {
    const out = { opened: [], dropped: [], waiting: [] };
    const ids = new Set();
    for (const u of (await store.get("mdusers")) || []) for (const id of await userDeals(u)) ids.add(id);
    for (const id of ids) {
      const d = await getDeal(id);
      if (!d || d.status !== "reserved" || !d.reservation) continue;
      const t = sec();
      const drop = async (why) => {
        d.status = t > d.offerDeadline ? "expired" : "offered";
        d.reservation = null;
        await putDeal(d);
        await emit("deal.reservation_ended", d.id + ":" + why, d, { reason: why });
        out.dropped.push(d.id);
      };
      if (t >= d.reservation.validBefore - 60) {
        await drop("expired");
        continue;
      }
      let wallet;
      try {
        wallet = await usableWallet(d.payerId);
      } catch (e) {
        await drop(e.code);
        continue;
      }
      if (wallet.toLowerCase() !== d.payer.toLowerCase()) {
        await drop("wallet_changed");
        continue;
      }
      if ((await tokenRead.balanceOf(d.payer)) < BigInt(d.amountRaw)) {
        out.waiting.push(d.id);
        continue;
      }
      if (await tokenRead.authorizationState(d.payer, offerDigest(d))) {
        await drop("signature_used"); // cancelled in the wallet, or used elsewhere
        continue;
      }
      const p = d.reservation;
      d.status = "opening";
      d.openingAt = now();
      await putDeal(d);
      try {
        const r = await sendOpen(d, p);
        d.openedTx = r.txHash;
        d.reservation = null;
        await putDeal(d);
        out.opened.push(d.id);
      } catch (e) {
        d.status = "reserved"; // the sanctions list, a limit or the node said no: try again next round
        await putDeal(d);
        out.waiting.push(d.id + ":" + (e.code || "error"));
      }
    }
    return out;
  }

  async function expireOld() {
    const t = sec();
    const ids = new Set();
    for (const u of (await store.get("mdusers")) || []) for (const id of await userDeals(u)) ids.add(id);
    for (const id of ids) {
      const d = await getDeal(id);
      if (!d) continue;
      if (["awaiting_offer", "offered"].includes(d.status) && t > d.offerDeadline) {
        d.status = "expired";
        await putDeal(d);
        await emit("deal.expired", d.id, d);
      }
      // a send that never showed up on chain: the payment can be tried again (the signature works once only)
      if (d.status === "opening" && now() - (d.openingAt || 0) > 30 * 60000) {
        d.status = t > d.offerDeadline ? "expired" : "offered";
        await putDeal(d);
      }
    }
  }

  async function ensureWatcher() {
    if (watcher) return watcher;
    watcher = createWatcher({
      reader, provider, relay, notify, onEvent, fromBlock: o.fromBlock, decimals: DEC, confirmations: o.confirmations ?? 2,
      initial: (await store.get("mwatch")) || null,
      save: (st) => store.set("mwatch", st),
    });
    return watcher;
  }

  /** One round: read the chain, remind and settle, open reservations, expire, resend webhooks. */
  async function step() {
    const w = await ensureWatcher();
    const read = await w.poll();
    const timed = await w.tick(sec());
    const reserved = await openReserved();
    await expireOld();
    await hooks.resume();
    return { read, timed, reserved };
  }
  let timer = null;
  function start(intervalMs = 15000) {
    if (timer) return;
    let busy = false;
    const run = async () => {
      if (busy) return;
      busy = true;
      try {
        await step();
      } catch (e) {
        console.error("[market]", e.message);
      } finally {
        busy = false;
      }
    };
    timer = setInterval(run, intervalMs);
    run();
  }
  const stop = () => {
    clearInterval(timer);
    timer = null;
  };
  async function rememberUser(u) {
    const all = (await store.get("mdusers")) || [];
    if (!all.includes(u)) await store.set("mdusers", [...all, u]);
  }

  // ---- HTTP ----
  const allowed = new Set((o.allowedOrigins || []).map((x) => String(x).replace(/\/$/, "")));
  function readJson(req) {
    return new Promise((resolve, reject) => {
      if (req.body && typeof req.body === "object") return resolve(req.body);
      let raw = "";
      req.on("data", (c) => {
        raw += c;
        if (raw.length > 20000) reject(new MarketError("too_large", "Request too large", 413));
      });
      req.on("end", () => {
        try {
          resolve(raw ? JSON.parse(raw) : {});
        } catch (e) {
          reject(new MarketError("bad_json", "Malformed JSON"));
        }
      });
      req.on("error", reject);
    });
  }
  function send(res, status, body) {
    res.statusCode = status;
    res.setHeader("content-type", "application/json; charset=utf-8");
    res.setHeader("cache-control", "no-store");
    res.end(JSON.stringify(plain(body)));
  }
  const publicConfig = () => ({
    chainId, token, tokenName, tokenVersion, decimals: DEC, symbol: o.symbol || "JPYC", escrow, relayer: o.relayer.address || null,
    walletUrl: o.walletUrl || null, rpcUrl: o.publicRpcUrl || null, reserveDays, consent: o.consent ? { version: o.consent.version, items: o.consent.items } : null,
  });

  async function route(req, res) {
    const url = new URL(req.url, "http://x");
    const path = url.pathname.replace(/\/+$/, "") || "/";
    const method = req.method;
    const origin = req.headers && req.headers.origin;
    const forPages = path === "/config" || path === "/me" || path.startsWith("/me/");
    if (forPages && origin && allowed.has(origin)) {
      res.setHeader("access-control-allow-origin", origin);
      res.setHeader("vary", "origin");
      res.setHeader("access-control-allow-headers", "authorization, content-type");
      res.setHeader("access-control-allow-methods", "GET, POST, DELETE");
      if (method === "OPTIONS") return send(res, 204, {});
    }
    if (method === "GET" && path === "/config") return send(res, 200, publicConfig());
    if (method === "GET" && path === "/healthz") return send(res, 200, { ok: true });

    // your server
    if (path.startsWith("/v1/")) {
      if (!isServer(req)) throw new MarketError("unauthorized", "Use your API key: Authorization: Bearer <apiKey>", 401);
      if (method === "POST" && path === "/v1/sessions") {
        const b = await readJson(req);
        if (!USER_RE.test(String(b.userId || ""))) throw new MarketError("bad_request", "userId is your user's id (1 to 128 letters, digits or . : @ - _)");
        await rememberUser(String(b.userId));
        return send(res, 200, mintSession(String(b.userId), Math.min(Math.max(Number(b.minutes) || 30, 1), 720)));
      }
      let m;
      if (method === "GET" && (m = path.match(/^\/v1\/users\/([^/]+)$/))) {
        const u = decodeURIComponent(m[1]);
        const w = USER_RE.test(u) ? await walletRec(u) : null;
        return send(res, 200, { object: "user", userId: u, wallet: w ? w.address : null, pendingWallet: w && w.pending ? { address: w.pending.address, effectiveAt: iso(w.pending.effectiveAt) } : null, consentVersion: w ? w.consentVersion || null : null, consentCurrent: consentCurrent(w) });
      }
      if (method === "POST" && path === "/v1/deals") {
        const b = await readJson(req);
        await rememberUser(String(b.payerId || ""));
        await rememberUser(String(b.payeeId || ""));
        const d = await createDeal(b);
        return send(res, d._existing ? 200 : 201, present(d));
      }
      if (method === "GET" && path === "/v1/deals") {
        const r = await store.get("mdo:" + String(url.searchParams.get("orderId") || ""));
        const d = r && (await getDeal(r.id));
        if (!d) throw new MarketError("not_found", "No deal for this order", 404);
        return send(res, 200, present(d));
      }
      if ((m = path.match(/^\/v1\/deals\/([^/]+)(\/cancel)?$/))) {
        const d = await getDeal(m[1]);
        if (!d) throw new MarketError("not_found", "No such deal", 404);
        if (method === "GET" && !m[2]) return send(res, 200, present(d));
        if (method === "POST" && m[2]) return send(res, 200, present(await cancelDeal(d)));
      }
      if (method === "GET" && path === "/v1/events") return send(res, 200, await hooks.list({ limit: Number(url.searchParams.get("limit")) || 50, after: url.searchParams.get("after") || undefined }));
      if (method === "POST" && (m = path.match(/^\/v1\/events\/(evt_[0-9a-f]{32})\/resend$/))) return send(res, 200, { results: await hooks.resend(m[1]) });
      throw new MarketError("not_found", "No such endpoint", 404);
    }

    // your users' pages
    if (path === "/me" || path.startsWith("/me/")) {
      const userId = sessionUser(req);
      if (!userId) throw new MarketError("unauthorized", "Sign in again (the session token is missing or expired)", 401);
      if (method === "GET" && path === "/me") {
        const w = await walletRec(userId);
        return send(res, 200, { userId, wallet: w ? w.address : null, receivingKey: !!(w && w.receiveXpub), pendingWallet: w && w.pending ? { address: w.pending.address, effectiveAt: iso(w.pending.effectiveAt) } : null, consentCurrent: consentCurrent(w), consent: o.consent || null });
      }
      if (method === "POST" && path === "/me/wallet/challenge") {
        const receiveXpub = readXpub((await readJson(req)).receiveXpub);
        const code = crypto.randomBytes(12).toString("hex");
        await store.set("mch:" + userId, { code, receiveXpub, exp: now() + 10 * 60000 });
        return send(res, 200, { message: registerMessage(userId, code, receiveXpub) });
      }
      if (method === "POST" && path === "/me/wallet") {
        const b = await readJson(req);
        const ch = await store.get("mch:" + userId);
        if (!ch || ch.exp < now()) throw new MarketError("expired", "Ask for a new message to sign", 409);
        await store.del?.("mch:" + userId); // once only
        let address;
        try {
          address = ethers.verifyMessage(registerMessage(userId, ch.code, ch.receiveXpub), b.signature);
        } catch (e) {
          throw new MarketError("bad_signature", "The signature could not be read");
        }
        // the page names the wallet it asked to sign: a signature over another message would recover some other address
        if (!ethers.isAddress(b.address) || address.toLowerCase() !== String(b.address).toLowerCase()) throw new MarketError("bad_signature", "Not signed by that wallet, or not over this message");
        if (o.consent && b.consent !== o.consent.version) throw new MarketError("consent_required", `Agree to the current terms (version ${o.consent.version})`, 409);
        const owner = await userOfAddress(address);
        if (owner && owner !== userId) throw new MarketError("wallet_taken", "This wallet belongs to another account", 409);
        const w = (await walletRec(userId)) || { userId };
        if (o.consent) Object.assign(w, { consentVersion: o.consent.version, consentAt: now() });
        let pending = null;
        if (!w.address || w.address.toLowerCase() === address.toLowerCase()) {
          w.address = address;
          w.pending = null;
          // signed by the registered wallet itself: a new receiving key applies to the next deals (the old ones keep theirs)
          if (ch.receiveXpub && ch.receiveXpub !== w.receiveXpub) Object.assign(w, { receiveXpub: ch.receiveXpub, receiveNext: 0 });
          await store.set("mwa:" + address.toLowerCase(), { userId });
          walletCache.set(userId, address);
        } else {
          if (await hasOpenDeals(userId)) throw new MarketError("deals_open", "The wallet cannot change while a deal is not finished", 409);
          pending = { address, receiveXpub: ch.receiveXpub || null, effectiveAt: now() + walletChangeMs };
          w.pending = pending;
          await hooks.emit(event("wallet.change_requested", `${userId}:${address}:${pending.effectiveAt}`, { userId, from: w.address, to: address, effectiveAt: iso(pending.effectiveAt) })).catch(() => {});
        }
        await store.set("mw:" + userId, w);
        if (walletChangeMs === 0 && pending) await walletRec(userId);
        return send(res, 200, { wallet: (await walletRec(userId)).address, pendingWallet: pending ? { address, effectiveAt: iso(pending.effectiveAt) } : null });
      }
      if (method === "POST" && path === "/me/consent") {
        const b = await readJson(req);
        if (!o.consent) return send(res, 200, { consentCurrent: true });
        if (b.consent !== o.consent.version) throw new MarketError("consent_required", `Agree to the current terms (version ${o.consent.version})`, 409);
        const w = await walletRec(userId);
        if (!w) throw new MarketError("no_wallet", "Register a wallet first", 409);
        Object.assign(w, { consentVersion: o.consent.version, consentAt: now() });
        await store.set("mw:" + userId, w);
        return send(res, 200, { consentCurrent: true });
      }
      if (method === "POST" && path === "/me/relay") {
        const b = await readJson(req);
        await usableWallet(userId);
        try {
          return send(res, 200, await relay.send({ to: b.to, data: b.data }, { userId }));
        } catch (e) {
          throw new MarketError(e.code || "relay_failed", e.message, 409);
        }
      }
      let m;
      if ((m = path.match(/^\/me\/deals\/([^/]+)(?:\/(prepare|offer|pay|reservation))?$/))) {
        const d = await getDeal(m[1]);
        if (!d || (userId !== d.payerId && userId !== d.payeeId)) throw new MarketError("not_found", "No such deal", 404);
        if (method === "GET" && !m[2]) return send(res, 200, await viewFor(d, userId));
        if (method === "POST" && m[2] === "prepare") return send(res, 200, await prepare(d, userId, (await readJson(req)).step));
        if (method === "POST" && m[2] === "offer") return send(res, 200, await viewFor(await submitOffer(d, userId, (await readJson(req)).signature), userId));
        if (method === "POST" && m[2] === "pay") {
          const r = await submitPay(d, userId, await readJson(req));
          return send(res, 200, { reserved: r.reserved, txHash: r.txHash || null, deal: await viewFor(r.deal, userId) });
        }
        if (method === "DELETE" && m[2] === "reservation") {
          const r = await cancelReservation(d, userId, (await readJson(req)).signature);
          return send(res, 200, { txHash: r.txHash, deal: await viewFor(r.deal, userId) });
        }
      }
      throw new MarketError("not_found", "No such endpoint", 404);
    }
    throw new MarketError("not_found", "No such endpoint", 404);
  }

  function handler(req, res) {
    route(req, res).catch((e) => {
      const status = e instanceof MarketError ? e.status : 500;
      if (status === 500) console.error("[market]", e);
      send(res, status, { error: { code: e.code || "internal", message: status === 500 ? "Something went wrong" : e.message } });
    });
  }

  return {
    handler, start, stop, step, relay, reader, mintSession,
    createDeal: async (b) => {
      await rememberUser(String(b.payerId || ""));
      await rememberUser(String(b.payeeId || ""));
      return present(await createDeal(b));
    },
    deal: async (id) => {
      const d = await getDeal(id);
      return d ? present(d) : null;
    },
    get watcher() {
      return watcher;
    },
  };
}

module.exports = { createMarketplace, MarketError };
