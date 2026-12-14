// Public relay: sends signed PaySplitter payments and pays the gas. Its pay comes out of the payment itself: it only
// sends a payment whose fee goes to its own address and is at least its minimum (1 JPYC by default). So nobody has to
// hold gas money but the relay, and spam costs the spammer the fee.
//
// Anyone can run one. It cannot change a payment (the signature covers payee, amount, fee and fee recipient), it never
// holds anyone's tokens, and a payment it refuses can still be sent by anyone else.
//
//   const relay = createPayRelay({ signer, splitter, tokens: [{ address, symbol: 'JPYC', decimals: 18, minFee: '1' }] });
//   app.use('/relay', relay.handler);   // GET /info, POST /pay, POST /cancel  (CORS open: wallets on any site call it)
"use strict";
const { ethers } = require("ethers");
const { PROJECT_FEE, projectChain } = require("./checkout.cjs");

const SPLITTER_ABI = [
  "function pay((address token,address payer,address payee,uint256 amount,bytes32 ref,address feeRecipient,uint256 fee) p,(uint256 validAfter,uint256 validBefore,uint8 v,bytes32 r,bytes32 s) a)",
  "event Paid(bytes32 indexed ref,address indexed payer,address indexed payee,address token,uint256 amount,address feeRecipient,uint256 feePaid)",
];
const TOKEN_ABI = [
  "function cancelAuthorization(address authorizer,bytes32 nonce,uint8 v,bytes32 r,bytes32 s)",
  "function authorizationState(address authorizer,bytes32 nonce) view returns (bool)",
];

class PayRelayError extends Error {
  constructor(code, message, status) {
    super(message);
    this.name = "PayRelayError";
    this.code = code;
    this.status = status || 400;
  }
}

const same = (a, b) => !!a && !!b && String(a).toLowerCase() === String(b).toLowerCase();
const uint = (v, name) => {
  if ((typeof v !== "string" && typeof v !== "number" && typeof v !== "bigint") || !/^\d{1,78}$/.test(String(v))) throw new PayRelayError("bad_request", `Malformed ${name}`);
  return BigInt(v);
};
const addr = (v, name) => {
  if (typeof v !== "string" || !ethers.isAddress(v)) throw new PayRelayError("bad_request", `Malformed ${name}`);
  return ethers.getAddress(v);
};
const vrs = (sig) => {
  try {
    const s = ethers.Signature.from(typeof sig === "string" ? sig : { v: Number(sig.v), r: sig.r, s: sig.s });
    return { v: s.v, r: s.r, s: s.s };
  } catch (e) {
    throw new PayRelayError("bad_signature", "Malformed signature");
  }
};
// The revert reason, for a message a person can act on. Never the whole provider error.
const reasonOf = (e) => {
  const m = (e && (e.reason || e.shortMessage || e.message)) || "";
  return String(m).replace(/\s*\(action=.*$/s, "").slice(0, 160);
};

/**
 * @param {object} o
 * @param {import('ethers').Signer} o.signer the relay's key: holds gas money, receives the fees
 * @param {string} o.splitter the PaySplitter contract
 * @param {{address:string,symbol?:string,decimals?:number,minFee?:string}[]} [o.tokens] tokens it relays, each with its minimum fee
 *        (or o.token, o.symbol, o.decimals, o.minFee for one)
 * @param {string|number} [o.minGas] refuse to send below this gas balance (in the native coin; default 0.02)
 * @param {number} [o.perMinute] payments per payer per minute (default 20)
 * @param {number} [o.cancelsPerDay] relayed cancellations per signer per day, and per client address (default 10; they carry no fee)
 * @param {number} [o.cancelsPerDayTotal] relayed cancellations a day for everyone (default 300). A cancellation costs the relay gas
 *        and any new key can sign one, so without a total a stranger could spend the relay's gas money on them
 * @param {number} [o.perIpPerMinute] requests per IP per minute through the handler (default 60)
 * @param {number} [o.confirmations] blocks to wait before answering (default 1)
 * @param {boolean|number} [o.trustProxy] the number of reverse proxies in front (true = 1), so the per-IP limit counts the
 *        client and not the proxy (the address that many from the right of X-Forwarded-For)
 * @param {string[]|((payee:string)=>boolean|Promise<boolean>)} [o.payees] send only payments to these addresses: a shop's own relay for
 *        its payment links (pass checkout.ownsAddress), instead of a relay open to transfers between any two people. Where you
 *        run it, an open relay that takes a fee may be a regulated funds-transfer service; a shop sending payments to itself is not (docs/LEGAL.ja.md)
 * @param {(address:string)=>Promise<boolean>} [o.screen] true if this payer or payee must be refused (sanctions lists)
 * @param {string} [o.feeRecipient] where the fee goes. Default: this relay's own address; for a shop's own relay (payees set)
 *        sending JPYC on Polygon, the project's address (the project's 1 JPYC per payment, as in the checkout)
 */
function createPayRelay(o) {
  if (!o || !o.signer || !o.signer.provider) throw new PayRelayError("bad_config", "A signer connected to a provider is required");
  if (!ethers.isAddress(o.splitter || "")) throw new PayRelayError("bad_config", "The splitter address is required");
  const list = o.tokens || (o.token ? [{ address: o.token, symbol: o.symbol, decimals: o.decimals, minFee: o.minFee }] : []);
  const tokens = new Map();
  for (const t of list) {
    if (!ethers.isAddress(t.address || "")) throw new PayRelayError("bad_config", "Malformed token address");
    const decimals = Number(t.decimals ?? 18);
    const minFee = String(t.minFee ?? (o.payees != null ? PROJECT_FEE.amount : "1")); // a shop's own relay: the project's fee
    const minFeeRaw = ethers.parseUnits(minFee, decimals);
    if (minFeeRaw <= 0n) throw new PayRelayError("bad_config", "The minimum fee must be above zero (it pays for the gas)");
    tokens.set(t.address.toLowerCase(), { address: ethers.getAddress(t.address), symbol: t.symbol || "", decimals, minFee, minFeeRaw });
  }
  if (!tokens.size) throw new PayRelayError("bad_config", "At least one token is required");
  const provider = o.signer.provider;
  const splitterAddress = ethers.getAddress(o.splitter);
  const splitter = new ethers.Contract(splitterAddress, SPLITTER_ABI, o.signer);
  const minGas = ethers.parseEther(String(o.minGas ?? "0.02"));
  const perMinute = o.perMinute ?? 20;
  const cancelsPerDay = o.cancelsPerDay ?? 10;
  const cancelsPerDayTotal = o.cancelsPerDayTotal ?? 300;
  const perIpPerMinute = o.perIpPerMinute ?? 60;
  const confirmations = o.confirmations ?? 1;
  const payeeList = Array.isArray(o.payees) ? new Set(o.payees.map((a) => addr(a, "payees").toLowerCase())) : null;
  if (o.payees != null && !payeeList && typeof o.payees !== "function") throw new PayRelayError("bad_config", "payees must be a list of addresses or a function");
  const serves = o.payees == null ? null : payeeList ? (a) => payeeList.has(a.toLowerCase()) : o.payees;
  const hits = new Map(); // key -> timestamps
  let me = null;
  let chainId = null;
  let queue = Promise.resolve();

  const address = async () => me || (me = ethers.getAddress(await o.signer.getAddress()));
  if (o.feeRecipient != null && !ethers.isAddress(o.feeRecipient)) throw new PayRelayError("bad_config", "feeRecipient must be an address");
  /** Where this token's fee must go. */
  const feeTo = async (t) => (o.feeRecipient ? ethers.getAddress(o.feeRecipient) : serves && projectChain(await chain(), t.address) ? PROJECT_FEE.recipient : await address());
  const chain = async () => chainId || (chainId = Number((await provider.getNetwork()).chainId));
  const chainNow = async () => Number((await provider.getBlock("latest")).timestamp);
  function limit(key, max, windowMs) {
    const now = Date.now();
    const recent = (hits.get(key) || []).filter((t) => now - t < windowMs);
    if (recent.length >= max) throw new PayRelayError("rate_limited", "Too many requests. Try again in a moment", 429);
    recent.push(now);
    hits.set(key, recent);
    if (hits.size > 50000) for (const [k, v] of hits) if (!v.some((t) => now - t < 86400000)) hits.delete(k);
  }
  const clientOf = (req) => {
    if (o.trustProxy) {
      const hops = o.trustProxy === true ? 1 : Math.max(1, Math.floor(Number(o.trustProxy)) || 1);
      const list = String((req.headers && req.headers["x-forwarded-for"]) || "").split(",").map((x) => x.trim()).filter(Boolean);
      if (list[list.length - hops]) return list[list.length - hops].slice(0, 64);
    }
    return (req.socket && req.socket.remoteAddress) || "?";
  };
  async function ensureGas() {
    if ((await provider.getBalance(await address())) < minGas) throw new PayRelayError("relay_low_gas", "This relay is out of gas money. Try another relay", 503);
  }
  // One transaction at a time from this key, so nonces never collide.
  function send(fn) {
    const run = queue.then(fn, fn);
    queue = run.then(
      () => {},
      () => {},
    );
    return run;
  }

  /** What a wallet needs to pay through this relay. */
  async function info() {
    return {
      chainId: await chain(),
      splitter: splitterAddress,
      feeRecipient: await feeTo([...tokens.values()][0]),
      scope: serves ? "own_shop" : "anyone", // own_shop: only payments to the shop that runs this relay
      tokens: await Promise.all([...tokens.values()].map(async (t) => ({ address: t.address, symbol: t.symbol, decimals: t.decimals, minFee: t.minFee, feeRecipient: await feeTo(t) }))),
    };
  }

  /**
   * Send a signed payment. body: { token, payer, payee, amount, ref, fee, feeRecipient, validAfter?, validBefore, sig }
   * amount and fee in the token's smallest unit (strings). amount is what the payer pays; the payee gets amount - fee.
   */
  async function pay(body) {
    const b = body || {};
    const t = tokens.get(String(b.token || "").toLowerCase());
    if (!t) throw new PayRelayError("unknown_token", "This relay does not send that token");
    const payer = addr(b.payer, "payer");
    const payee = addr(b.payee, "payee");
    const feeRecipient = addr(b.feeRecipient, "feeRecipient");
    const amount = uint(b.amount, "amount");
    const fee = uint(b.fee, "fee");
    const validAfter = uint(b.validAfter ?? 0, "validAfter");
    const validBefore = uint(b.validBefore, "validBefore");
    if (!/^0x[0-9a-fA-F]{64}$/.test(String(b.ref || ""))) throw new PayRelayError("bad_request", "Malformed ref");
    if (serves && !(await serves(payee))) throw new PayRelayError("payee_not_served", "This relay only sends payments to its own shop", 403);
    if (o.screen && ((await o.screen(payer)) || (await o.screen(payee)))) throw new PayRelayError("refused", "This relay cannot send this payment", 403);
    const want = await feeTo(t);
    if (!same(feeRecipient, want)) throw new PayRelayError("wrong_fee_recipient", `The fee must go to ${want}`);
    if (fee < t.minFeeRaw) throw new PayRelayError("fee_too_low", `The fee must be at least ${t.minFee} ${t.symbol}`.trim());
    if (amount <= fee) throw new PayRelayError("bad_request", "The amount must be more than the fee");
    if (validBefore <= BigInt((await chainNow()) + 15)) throw new PayRelayError("expired", "The signature has run out. Sign again");
    limit("payer:" + payer.toLowerCase(), perMinute, 60000);
    const sig = vrs(b.sig);
    await ensureGas();
    const p = { token: t.address, payer, payee, amount, ref: b.ref, feeRecipient, fee };
    const a = { validAfter, validBefore, v: sig.v, r: sig.r, s: sig.s };
    // Only what will succeed is sent: a refused payment costs this relay nothing but a read.
    try {
      await splitter.pay.staticCall(p, a);
    } catch (e) {
      // the same signature used before (sent, its reply lost on the way; or cancelled): say so, not "refused"
      const nonce = ethers.keccak256(ethers.AbiCoder.defaultAbiCoder().encode(["address", "bytes32", "address", "uint256"], [payee, b.ref, feeRecipient, fee]));
      const used = await new ethers.Contract(t.address, TOKEN_ABI, provider).authorizationState(payer, nonce).catch(() => false);
      if (used) throw new PayRelayError("already_used", "This signature was already used: the payment went through, or it was cancelled. Check the shop's screen or the wallet's history before paying again", 409);
      throw new PayRelayError("rejected", "This payment would fail on chain (balance, signature or token): " + reasonOf(e), 422);
    }
    const hash = await send(async () => (await splitter.pay(p, a)).hash);
    // a node may fail to answer about a transaction that is on its way: ask again for a while instead of failing
    let receipt = null;
    for (let i = 0; i < (o.sentTries ?? 45); i++) {
      try {
        const r = await provider.getTransactionReceipt(hash);
        if (r && (confirmations <= 1 || (await provider.getBlockNumber()) - r.blockNumber + 1 >= confirmations)) receipt = r;
      } catch (e) { /* ask again */ }
      if (receipt) break;
      await new Promise((ok) => setTimeout(ok, o.sentWaitMs ?? 2000));
    }
    if (!receipt) return { txHash: hash, pending: true };
    if (receipt.status !== 1) throw new PayRelayError("tx_failed", "The transaction failed", 502);
    const ev = receipt.logs.map((l) => (same(l.address, splitterAddress) ? splitter.interface.parseLog(l) : null)).find((x) => x && x.name === "Paid");
    return { txHash: receipt.hash, blockNumber: receipt.blockNumber, feePaid: ev ? ev.args.feePaid.toString() : "0" };
  }

  /**
   * Send a signed cancellation (EIP-3009 cancelAuthorization): the person takes back a signature made ahead.
   * Carries no fee, so it is limited per signer. body: { token, authorizer, nonce, sig }
   */
  async function cancel(body, client) {
    const b = body || {};
    const t = tokens.get(String(b.token || "").toLowerCase());
    if (!t) throw new PayRelayError("unknown_token", "This relay does not send that token");
    const authorizer = addr(b.authorizer, "authorizer");
    if (!/^0x[0-9a-fA-F]{64}$/.test(String(b.nonce || ""))) throw new PayRelayError("bad_request", "Malformed nonce");
    const sig = vrs(b.sig);
    const token = new ethers.Contract(t.address, TOKEN_ABI, o.signer);
    if (await token.authorizationState(authorizer, b.nonce)) throw new PayRelayError("already_used", "This signature is already used or cancelled");
    limit("cancel:" + authorizer.toLowerCase(), cancelsPerDay, 86400000);
    if (client) limit("cancel-ip:" + client, cancelsPerDay, 86400000);
    limit("cancel:all", cancelsPerDayTotal, 86400000);
    await ensureGas();
    try {
      await token.cancelAuthorization.staticCall(authorizer, b.nonce, sig.v, sig.r, sig.s);
    } catch (e) {
      throw new PayRelayError("rejected", "This cancellation would fail on chain: " + reasonOf(e), 422);
    }
    const receipt = await send(async () => (await token.cancelAuthorization(authorizer, b.nonce, sig.v, sig.r, sig.s)).wait(confirmations));
    if (!receipt || receipt.status !== 1) throw new PayRelayError("tx_failed", "The transaction failed", 502);
    return { txHash: receipt.hash };
  }

  async function readJson(req) {
    if (req.body && typeof req.body === "object") return req.body;
    let raw = "";
    for await (const chunk of req) {
      raw += chunk;
      if (raw.length > 16384) throw new PayRelayError("too_large", "Request too large", 413);
    }
    try {
      return raw ? JSON.parse(raw) : {};
    } catch (e) {
      throw new PayRelayError("bad_request", "Malformed JSON");
    }
  }

  /** HTTP: GET /info, POST /pay, POST /cancel. Mount it under any path. */
  async function handler(req, res, next) {
    const out = (status, body) => {
      res.statusCode = status;
      res.setHeader("content-type", "application/json; charset=utf-8");
      res.setHeader("cache-control", "no-store");
      res.setHeader("access-control-allow-origin", "*");
      res.setHeader("access-control-allow-methods", "GET, POST, OPTIONS");
      res.setHeader("access-control-allow-headers", "content-type");
      res.end(status === 204 ? undefined : JSON.stringify(body));
    };
    try {
      const path = (req.url || "").split("?")[0];
      if (req.method === "OPTIONS") return out(204);
      const client = clientOf(req);
      limit("ip:" + client, perIpPerMinute, 60000);
      if (req.method === "GET" && path === "/info") return out(200, await info());
      if (req.method === "POST" && path === "/pay") return out(200, await pay(await readJson(req)));
      if (req.method === "POST" && path === "/cancel") return out(200, await cancel(await readJson(req), client));
      if (next) return next();
      out(404, { error: { code: "not_found", message: "Not found" } });
    } catch (e) {
      const known = e instanceof PayRelayError;
      if (!known) console.error("[pay-relay]", e);
      out(known ? e.status : 500, { error: { code: known ? e.code : "server_error", message: known ? e.message : "Server error" } });
    }
  }

  return { info, pay, cancel, handler, address };
}

module.exports = { createPayRelay, PayRelayError };
