// A shop that prices in yen and takes any coin: the chain's own coin (POL, ETH), any token, and JPYC among them.
//
//   const { createCoinCheckout } = require("yenrail/coin-checkout");
//   const checkout = createCoinCheckout({
//     rpcUrl, chainId: 137, payeeKey: XPUB, coinPay: COINPAY, splitter: SPLITTER, gasWallet,
//     assets: [
//       { symbol: "POL", native: true, decimals: 18 },                                   // nobody can freeze the chain's coin
//       { symbol: "WETH", token: WETH, decimals: 18, rateAs: "ETH" },
//       { symbol: "JPYC", token: JPYC, decimals: 18, yen: true, eip3009: { name: "JPY Coin", version: "1" } },   // one unit is one yen; the buyer pays no gas
//     ],
//     rates: agreeingRates([chainlinkRates({ provider, feeds: POLYGON_FEEDS }), myOtherSource]),
//     feeYen: "1", feeRecipient,
//   });
//   app.use("/pay", checkout.handler);
//   const invoice = await checkout.createInvoice({ amount: "1200", orderId });           // 1,200 yen
//   checkout.watch();
//
// How it works. The price of an order is the shop's own: for each coin the server works out how much of it is worth
// the invoice's yen now, and holds that amount for a few minutes (a quote). The buyer picks a coin and pays the quoted
// amount: straight to the shop's address, through CoinPay (a transaction from their wallet) or, for a token with
// signed transfers, through PaySplitter (one signature, the shop's gas wallet sends it). The server reads the Paid
// event from the chain and marks the invoice paid when the amount covers a quote that was valid at that block.
//
// No token's issuer can stop the shop (it can drop a coin and keep selling in the others), nothing here holds anyone's
// money, and no price feed is on chain. What the shop takes on: a coin that is not worth a fixed number of yen moves
// after it is received, until the shop sells it (or keeps it by choice). `margin` adds a cushion to quotes.
"use strict";
const crypto = require("node:crypto");
const { ethers } = require("ethers");
const { PROJECT_FEE } = require("./checkout.cjs");
const { createReceiving } = require("./receiving.cjs");
const { createLimiter } = require("./limit.cjs");
const { createEventLog } = require("./events.cjs");
const S = require("./shop-api.cjs");
const { ONE } = require("./rates.cjs");

const PAID_EVENT = "event Paid(bytes32 indexed ref,address indexed payer,address indexed payee,address token,uint256 amount,address feeRecipient,uint256 feePaid)";
const COINPAY_ABI = [
  "function payNative(address payee,bytes32 ref,address feeRecipient,uint256 fee) payable",
  "function payToken(address token,address payee,uint256 amount,bytes32 ref,address feeRecipient,uint256 fee)",
  PAID_EVENT,
];
const SPLITTER_ABI = [
  "function pay((address token,address payer,address payee,uint256 amount,bytes32 ref,address feeRecipient,uint256 fee) p,(uint256 validAfter,uint256 validBefore,uint8 v,bytes32 r,bytes32 s) a)",
  PAID_EVENT,
];
const ERC20_ABI = ["function approve(address spender,uint256 amount) returns (bool)", "function balanceOf(address) view returns (uint256)"];
const AUTH_FIELDS = [
  { name: "from", type: "address" }, { name: "to", type: "address" }, { name: "value", type: "uint256" },
  { name: "validAfter", type: "uint256" }, { name: "validBefore", type: "uint256" }, { name: "nonce", type: "bytes32" },
];

class CoinCheckoutError extends Error {
  constructor(code, message, status) {
    super(message);
    this.name = "CoinCheckoutError";
    this.code = code;
    this.status = status || 400;
  }
}
const same = (a, b) => !!a && !!b && String(a).toLowerCase() === String(b).toLowerCase();
const ceilDiv = (a, b) => (a + b - 1n) / b;
const memoryStore = () => {
  const m = new Map();
  return { get: (id) => m.get(id) || null, set: (id, v) => void m.set(id, v), del: (id) => void m.delete(id), list: (prefix = "") => [...m.entries()].filter(([k]) => k.startsWith(prefix)).map(([, v]) => v) };
};

/**
 * @param {object} o
 * @param {string} [o.payee] the shop's wallet, or
 * @param {string} [o.payeeKey] the shop's xpub: an address per order (server/receiving.cjs)
 * @param {string} [o.rpcUrl]
 * @param {import('ethers').Provider} [o.provider]
 * @param {number} o.chainId
 * @param {string} [o.coinPay] a deployed CoinPay: needed for the chain's coin and for tokens without signed transfers
 * @param {string} [o.splitter] a deployed PaySplitter: needed for tokens with signed transfers (eip3009)
 * @param {import('ethers').Signer} [o.gasWallet] sends the signed transfers, so those buyers pay no gas
 * @param {{symbol:string,native?:boolean,token?:string,decimals:number,yen?:boolean,rateAs?:string,eip3009?:{name:string,version:string}}[]} o.assets
 *        what the shop takes. native: the chain's coin. yen: one unit is one yen (no rate is asked). rateAs: priced as another symbol (WETH as ETH)
 * @param {(symbol:string)=>Promise<bigint>} [o.rates] yen per unit, scaled by 1e18 (server/rates.cjs). Needed unless every asset is `yen`
 * @param {string} [o.feeYen] the fee per payment in yen, taken out of what the shop receives (default "0")
 * @param {string} [o.feeRecipient]
 * @param {number} [o.quoteMinutes] how long a quoted amount is held (default 10)
 * @param {number} [o.graceSeconds] a payment mined this long after its quote ran out still counts (default 120)
 * @param {number} [o.margin] added to every quote of a coin that moves against the yen (0.01 = 1%; default 0)
 * @param {number} [o.confirmations] blocks before an invoice counts as paid (default 5; 1 on a local test chain)
 * @param {(invoice:object)=>any} [o.onPaid]
 * @param {(address:string)=>Promise<boolean>} [o.screen] true if this payer must be refused, for payments this server sends
 * @param {{url:string,secret:string}[]} [o.webhooks] told of payment.paid, kept until answered (server/events.cjs)
 * @param {string[]|"*"} [o.payOrigins] sites whose pages may call the pay routes
 * @param {{get:Function,set:Function,list:Function}} [o.store]
 */
function createCoinCheckout(o) {
  o = o || {};
  const bad = (m) => new CoinCheckoutError("bad_config", m);
  if (o.payee != null ? !ethers.isAddress(o.payee) : !o.payeeKey) throw bad("payee must be an address (or give payeeKey)");
  if (o.chainId == null) throw bad("chainId is required");
  // On Polygon: the project's 1 yen per payment unless the shop sets a fee of its own, and the PaySplitter deployed for
  // everyone for the coins that carry signed transfers (JPYC, USDC), as in the checkout
  if (PROJECT_FEE.chains.includes(Number(o.chainId))) {
    if (o.feeYen === undefined) o = Object.assign({}, o, { feeYen: PROJECT_FEE.amount, feeRecipient: PROJECT_FEE.recipient });
    if (o.splitter === undefined) o = Object.assign({}, o, { splitter: PROJECT_FEE.splitter });
  }
  if (!Array.isArray(o.assets) || !o.assets.length) throw bad("assets must list at least one coin");
  for (const k of ["coinPay", "splitter", "feeRecipient"]) if (o[k] != null && !ethers.isAddress(o[k])) throw bad(`${k} must be an address`);
  const provider = o.provider || (o.gasWallet && o.gasWallet.provider) || new ethers.JsonRpcProvider(o.rpcUrl, Number(o.chainId), { staticNetwork: true, cacheTimeout: -1 });
  const store = o.store || memoryStore();
  if (!store.list) throw bad("the store needs list()");
  const assets = new Map();
  for (const a of o.assets) {
    if (!a || !a.symbol || assets.has(a.symbol)) throw bad("each asset needs a symbol of its own");
    if (!Number.isInteger(a.decimals) || a.decimals < 0 || a.decimals > 36) throw bad(`${a.symbol}: decimals`);
    if (a.native ? a.token != null : !ethers.isAddress(a.token || "")) throw bad(`${a.symbol}: give native: true or a token address`);
    if (a.eip3009 && (a.native || !a.eip3009.name || !a.eip3009.version)) throw bad(`${a.symbol}: eip3009 needs the token's EIP-712 name and version`);
    const how = a.native ? "native" : a.eip3009 && o.splitter && o.gasWallet ? "eip3009" : "erc20";
    if (how !== "eip3009" && !o.coinPay) throw bad(`${a.symbol} needs coinPay (a deployed CoinPay)`);
    if (!a.yen && typeof o.rates !== "function") throw bad(`${a.symbol} needs rates (or yen: true)`);
    assets.set(a.symbol, Object.assign({}, a, { how, token: a.native ? ethers.ZeroAddress : ethers.getAddress(a.token) }));
  }
  let feeYen18;
  try {
    feeYen18 = ethers.parseUnits(String(o.feeYen ?? "0"), 18);
  } catch (e) {
    throw bad("feeYen must be a number of yen");
  }
  if (feeYen18 < 0n || (feeYen18 > 0n && !o.feeRecipient)) throw bad("a fee needs a feeRecipient");
  const feeRecipient = feeYen18 > 0n ? ethers.getAddress(o.feeRecipient) : ethers.ZeroAddress;
  const margin = BigInt(Math.round((o.margin ?? 0) * 1e6));
  if (margin < 0n || margin > 500000n) throw bad("margin must be from 0 to 0.5");
  const quoteSeconds = Math.round((o.quoteMinutes ?? 10) * 60);
  const grace = o.graceSeconds ?? 120;
  const confirmations = o.confirmations ?? (Number(o.chainId) === 31337 ? 1 : 5);
  let receiving;
  try {
    receiving = o.payeeKey ? createReceiving(o.payeeKey, store) : null;
  } catch (e) {
    throw bad(e.message);
  }
  const coinPayI = new ethers.Interface(COINPAY_ABI);
  const splitterI = new ethers.Interface(SPLITTER_ABI);
  const erc20I = new ethers.Interface(ERC20_ABI);
  const paidTopic = coinPayI.getEvent("Paid").topicHash;
  const splitterWrite = o.splitter && o.gasWallet ? new ethers.Contract(o.splitter, SPLITTER_ABI, o.gasWallet) : null;
  const limiter = createLimiter(o.rateLimit || {});
  let endpoints;
  try {
    endpoints = S.checkEndpoints(o.webhooks);
  } catch (e) {
    throw bad(e.message);
  }
  const hooks = endpoints && endpoints.length ? createEventLog({ store, endpoints, retryMs: o.webhookRetryMs }) : null;
  const payOrigins = o.payOrigins === "*" ? "*" : new Set(o.payOrigins || []);
  const chainNow = async () => (await provider.getBlock("latest")).timestamp;
  const human = (raw, decimals) => {
    const s = ethers.formatUnits(raw, decimals);
    return s.endsWith(".0") ? s.slice(0, -2) : s;
  };
  let queue = Promise.resolve();
  const busy = new Set();

  const load = async (id) => {
    const inv = typeof id === "string" && /^civ_[0-9a-f]{32}$/.test(id) ? await store.get(id) : null;
    if (!inv) throw new CoinCheckoutError("no_invoice", "Unknown invoice", 404);
    return inv;
  };

  /** input: { amount (yen, a decimal string), orderId?, memo?, expiresInMinutes? (default 60) } */
  async function createInvoice(input) {
    input = input || {};
    let yen18;
    try {
      yen18 = ethers.parseUnits(String(input.amount), 18);
    } catch (e) {
      throw new CoinCheckoutError("bad_amount", "Malformed amount");
    }
    if (yen18 <= feeYen18) throw new CoinCheckoutError("bad_amount", "The amount must be more than the fee");
    const fresh = receiving ? await receiving.take() : null;
    const now = Date.now();
    const inv = {
      id: "civ_" + crypto.randomBytes(16).toString("hex"), kind: "coin_invoice", status: "open", amountYen: human(yen18, 18),
      orderId: input.orderId == null ? null : String(input.orderId).slice(0, 200), memo: input.memo ? String(input.memo).slice(0, 140) : "",
      createdAt: now, expiresAt: now + Math.round((input.expiresInMinutes ?? 60) * 60000),
      payee: fresh ? fresh.address : ethers.getAddress(o.payee), payeeIndex: fresh ? fresh.index : null,
      quotes: {}, paid: null, unmatched: [],
    };
    await store.set(inv.id, inv);
    return inv;
  }

  /** The amount of one coin that pays this invoice now. A quote still valid is kept; else a new one is made at the rate of this moment. */
  async function quoteOne(inv, a, t) {
    const list = inv.quotes[a.symbol] || [];
    const last = list[list.length - 1];
    if (last && last.validUntil - t > 30) return last;
    const unit = 10n ** BigInt(a.decimals);
    let rate18 = ONE;
    let amountRaw;
    const yen18 = ethers.parseUnits(inv.amountYen, 18);
    if (a.yen) amountRaw = ceilDiv(yen18 * unit, ONE);
    else {
      rate18 = await o.rates(a.rateAs || a.symbol);
      if (typeof rate18 !== "bigint" || rate18 <= 0n) throw new CoinCheckoutError("no_rate", `No rate for ${a.symbol}`, 503);
      amountRaw = ceilDiv(yen18 * unit * (1000000n + margin), rate18 * 1000000n); // rounded up: the shop is never short by a rounding
    }
    const feeRaw = feeYen18 > 0n ? ceilDiv(feeYen18 * unit, rate18) : 0n;
    if (amountRaw <= feeRaw) throw new CoinCheckoutError("bad_amount", "The amount is not more than the fee in " + a.symbol);
    const q = { amountRaw: amountRaw.toString(), feeRaw: feeRaw.toString(), rate18: rate18.toString(), at: t, validUntil: t + quoteSeconds };
    inv.quotes[a.symbol] = [...list.slice(-9), q]; // the last ten: a payment is checked against the quote it was made on
    return q;
  }

  /** What the pay page shows: the invoice and, for each coin, the amount and how to pay it. */
  async function quote(id) {
    const inv = await load(id);
    if (inv.status === "paid" || Date.now() > inv.expiresAt) return view(inv, []);
    const t = await chainNow();
    const ref = ethers.id(inv.id);
    const options = [];
    for (const a of assets.values()) {
      let q;
      try {
        q = await quoteOne(inv, a, t);
      } catch (e) {
        options.push({ symbol: a.symbol, available: false, reason: e.code === "no_rate" || e.name === "RateError" ? "no_rate" : "error" }); // one coin without a rate does not hide the others
        continue;
      }
      const opt = {
        symbol: a.symbol, available: true, how: a.how, token: a.native ? null : a.token, decimals: a.decimals,
        amount: human(BigInt(q.amountRaw), a.decimals), amountRaw: q.amountRaw, fee: human(BigInt(q.feeRaw), a.decimals),
        rate: a.yen ? "1" : human(BigInt(q.rate18), 18), validUntil: q.validUntil, gasless: a.how === "eip3009",
      };
      if (a.how === "native") opt.tx = { to: o.coinPay, value: ethers.toBeHex(BigInt(q.amountRaw)), data: coinPayI.encodeFunctionData("payNative", [inv.payee, ref, feeRecipient, q.feeRaw]) };
      if (a.how === "erc20") {
        opt.approve = { to: a.token, data: erc20I.encodeFunctionData("approve", [o.coinPay, q.amountRaw]) };
        opt.tx = { to: o.coinPay, data: coinPayI.encodeFunctionData("payToken", [a.token, inv.payee, q.amountRaw, ref, feeRecipient, q.feeRaw]) };
      }
      if (a.how === "eip3009") {
        // the buyer fills in `from` and signs; the nonce fixes the shop, the order and the fee (PaySplitter.nonceOf)
        opt.typedData = {
          domain: { name: a.eip3009.name, version: String(a.eip3009.version), chainId: Number(o.chainId), verifyingContract: a.token },
          types: { ReceiveWithAuthorization: AUTH_FIELDS }, primaryType: "ReceiveWithAuthorization",
          message: { from: null, to: o.splitter, value: q.amountRaw, validAfter: "0", validBefore: String(q.validUntil), nonce: ethers.keccak256(ethers.AbiCoder.defaultAbiCoder().encode(["address", "bytes32", "address", "uint256"], [inv.payee, ref, feeRecipient, q.feeRaw])) },
        };
      }
      options.push(opt);
    }
    await store.set(inv.id, inv);
    return view(inv, options);
  }
  const view = (inv, options) => ({
    id: inv.id, status: inv.status === "paid" ? "paid" : Date.now() > inv.expiresAt ? "expired" : "open", amountYen: inv.amountYen, memo: inv.memo,
    expiresAt: inv.expiresAt, payee: inv.payee, chainId: Number(o.chainId), ref: ethers.id(inv.id), options,
    paid: inv.paid ? { symbol: inv.paid.symbol, amount: inv.paid.amount, rate: inv.paid.rate, txHash: inv.paid.txHash, payer: inv.paid.payer } : null,
  });

  /** Does this Paid event pay this invoice? It must be to the invoice's address, in a coin the shop takes, for at least a quote that was valid at that block. */
  function fits(inv, ev, from, blockTime) {
    if (ev.args.ref !== ethers.id(inv.id) || !same(ev.args.payee, inv.payee)) return { ok: false, reason: "other_invoice" };
    const a = [...assets.values()].find((x) => same(x.token, ev.args.token) && (x.how === "eip3009" ? same(from, o.splitter) : same(from, o.coinPay)));
    if (!a) return { ok: false, reason: "unknown_coin" };
    // Whoever pays names the fee and its recipient on chain. A fee to anyone but this shop's recipient did not reach
    // the shop, and neither did one above what was quoted: such a payment is short by that much.
    const quotes0 = inv.quotes[a.symbol] || [];
    const maxFee = quotes0.reduce((m, q) => (BigInt(q.feeRaw) > m ? BigInt(q.feeRaw) : m), 0n);
    if (ev.args.feePaid > 0n && (!same(ev.args.feeRecipient, feeRecipient) || ev.args.feePaid > maxFee)) return { ok: false, reason: "short", symbol: a.symbol };
    const quotes = inv.quotes[a.symbol] || [];
    const covered = quotes.filter((q) => BigInt(q.amountRaw) <= ev.args.amount);
    if (!covered.length) return { ok: false, reason: "short", symbol: a.symbol };
    const q = covered.filter((x) => blockTime <= x.validUntil + grace).pop();
    if (!q) return { ok: false, reason: "late", symbol: a.symbol };
    return { ok: true, a, q };
  }

  async function markPaid(inv, a, q, ev, txHash, blockTime) {
    if (inv.status === "paid") return inv;
    inv.status = "paid";
    inv.paid = {
      symbol: a.symbol, token: a.native ? null : a.token, amount: human(ev.args.amount, a.decimals), amountRaw: ev.args.amount.toString(),
      fee: human(ev.args.feePaid, a.decimals), rate: a.yen ? "1" : human(BigInt(q.rate18), 18), // yen per unit when the amount was quoted: the yen value booked for this sale is inv.amountYen
      payer: ethers.getAddress(ev.args.payer), txHash, paidAt: blockTime * 1000,
    };
    await store.set(inv.id, inv);
    if (o.onPaid) await o.onPaid(inv);
    if (hooks) hooks.emit({ object: "event", id: S.eventId("payment.paid", inv.id), type: "payment.paid", createdAt: new Date().toISOString(), data: present(inv) }).catch((e) => console.error("[coin-checkout] event", e.message));
    return inv;
  }
  const present = (inv) => ({
    object: "coin_payment", id: inv.id, status: inv.status, amountYen: inv.amountYen, orderId: inv.orderId, memo: inv.memo,
    coin: inv.paid ? inv.paid.symbol : null, amount: inv.paid ? inv.paid.amount : null, fee: inv.paid ? inv.paid.fee : null, rate: inv.paid ? inv.paid.rate : null,
    payer: inv.paid ? inv.paid.payer : null, payee: inv.payee, txHash: inv.paid ? inv.paid.txHash : null,
    createdAt: new Date(inv.createdAt).toISOString(), paidAt: inv.paid ? new Date(inv.paid.paidAt).toISOString() : null,
  });

  /** Read one transaction and, if it pays this invoice, mark it paid. A payment that came late or short is kept in inv.unmatched for the shop to see. */
  async function confirm(body) {
    const inv = await load(body && body.invoiceId);
    if (inv.status === "paid") return inv;
    const txHash = String((body && body.txHash) || "");
    if (!/^0x[0-9a-fA-F]{64}$/.test(txHash)) throw new CoinCheckoutError("bad_tx", "Malformed transaction hash");
    const receipt = await provider.getTransactionReceipt(txHash);
    if (!receipt) throw new CoinCheckoutError("not_found", "The transaction is not on chain yet", 409);
    if (receipt.status !== 1) throw new CoinCheckoutError("not_paid", "The transaction failed");
    if (confirmations > 1 && (await provider.getBlockNumber()) - receipt.blockNumber + 1 < confirmations) throw new CoinCheckoutError("pending", "Waiting for confirmations", 409);
    return settleLogs(inv, receipt.logs, txHash, (await provider.getBlock(receipt.blockNumber)).timestamp);
  }
  async function settleLogs(inv, logs, txHash, blockTime) {
    let why = "no_paid_event";
    for (const l of logs) {
      if (l.topics[0] !== paidTopic || !(same(l.address, o.coinPay) || same(l.address, o.splitter))) continue;
      const ev = coinPayI.parseLog(l);
      const r = fits(inv, ev, l.address, blockTime);
      if (r.ok) return markPaid(inv, r.a, r.q, ev, txHash, blockTime);
      why = r.reason;
      if ((r.reason === "late" || r.reason === "short") && !inv.unmatched.some((u) => u.txHash === txHash)) {
        // money did reach the shop, but not on a quote: the shop decides (accept it, or send it back)
        inv.unmatched.push({ txHash, symbol: r.symbol, amount: human(ev.args.amount - (same(ev.args.feeRecipient, feeRecipient) ? 0n : ev.args.feePaid), assets.get(r.symbol).decimals), payer: ethers.getAddress(ev.args.payer), reason: r.reason, at: blockTime * 1000 });
        await store.set(inv.id, inv);
      }
    }
    throw new CoinCheckoutError("not_paid", "The transaction does not pay this invoice: " + why);
  }

  /** The shop accepts a payment that came late or short (in inv.unmatched) as payment in full. */
  async function accept(id, txHash) {
    const inv = await load(id);
    if (inv.status === "paid") return inv;
    const u = inv.unmatched.find((x) => x.txHash === txHash);
    if (!u) throw new CoinCheckoutError("not_found", "No such payment waiting for this invoice", 404);
    const a = assets.get(u.symbol);
    const receipt = await provider.getTransactionReceipt(txHash);
    const l = receipt.logs.find((x) => x.topics[0] === paidTopic && (same(x.address, o.coinPay) || same(x.address, o.splitter)));
    const ev = coinPayI.parseLog(l);
    const q = (inv.quotes[u.symbol] || []).slice(-1)[0];
    inv.acceptedBy = "shop";
    return markPaid(inv, a, q, ev, txHash, Math.floor(u.at / 1000));
  }

  /** A token with signed transfers: the buyer signed the quoted amount; the gas wallet sends it. body: { invoiceId, symbol, payer, sig: { v, r, s } } */
  async function submit(body) {
    const inv = await load(body && body.invoiceId);
    if (inv.status === "paid") return inv;
    if (Date.now() > inv.expiresAt) throw new CoinCheckoutError("expired", "The invoice has expired");
    const a = assets.get(String(body.symbol));
    if (!a || a.how !== "eip3009") throw new CoinCheckoutError("bad_request", "This coin is not paid by signature");
    if (!ethers.isAddress(body.payer) || same(body.payer, inv.payee)) throw new CoinCheckoutError("bad_payer", "Malformed payer address");
    if (o.screen && (await o.screen(body.payer))) throw new CoinCheckoutError("refused", "This wallet cannot pay here");
    const q = (inv.quotes[a.symbol] || []).slice(-1)[0];
    if (!q || (await chainNow()) + 15 >= q.validUntil) throw new CoinCheckoutError("quote_expired", "The quoted amount has run out; ask for a new one", 409);
    if (busy.has(inv.id)) throw new CoinCheckoutError("in_progress", "A payment for this invoice is already being sent", 409);
    busy.add(inv.id);
    try {
      const sig = body.sig || {};
      const args = [{ token: a.token, payer: body.payer, payee: inv.payee, amount: q.amountRaw, ref: ethers.id(inv.id), feeRecipient, fee: q.feeRaw }, { validAfter: 0, validBefore: q.validUntil, v: sig.v, r: sig.r, s: sig.s }];
      try {
        await splitterWrite.pay.staticCall(...args);
      } catch (e) {
        throw new CoinCheckoutError("rejected", "The token refused the payment (signature, balance or expiry)");
      }
      const run = queue.then(async () => {
        const tx = await splitterWrite.pay(...args);
        return tx.wait(confirmations);
      });
      queue = run.catch(() => {});
      const receipt = await run;
      return await settleLogs(inv, receipt.logs, receipt.hash, (await provider.getBlock(receipt.blockNumber)).timestamp);
    } finally {
      busy.delete(inv.id);
    }
  }

  // ───────── Finding payments the buyer did not report (the page was closed) ─────────
  const STATE = "ccw_state";
  let scanning = null;
  let logChunk = Math.max(1, Math.floor(o.logChunk || 2000));
  /** One look at the chain: Paid events for the open invoices since the last look. */
  function tick() {
    if (scanning) return scanning;
    scanning = (async () => {
      if (hooks) await hooks.resume();
      const latest = (await provider.getBlockNumber()) - (confirmations - 1);
      const saved = await store.get(STATE);
      let from = saved && Number.isInteger(saved.block) ? saved.block + 1 : Math.max(0, latest - 2000);
      const open = (await store.list("civ_")).filter((x) => x && x.kind === "coin_invoice" && x.status !== "paid" && Date.now() < x.expiresAt + grace * 1000 + 3600000);
      const byRef = new Map(open.map((inv) => [ethers.id(inv.id), inv]));
      const addresses = [o.coinPay, o.splitter].filter(Boolean);
      const refs = [...byRef.keys()];
      while (from <= latest && refs.length) {
        const to = Math.min(latest, from + logChunk - 1);
        const logs = [];
        try {
          for (let i = 0; i < refs.length; i += 200) logs.push(...(await provider.getLogs({ address: addresses, fromBlock: from, toBlock: to, topics: [paidTopic, refs.slice(i, i + 200)] })));
        } catch (e) {
          if (logChunk === 1) throw e;
          logChunk = Math.max(1, Math.floor(logChunk / 2)); // the node limits the range (100 blocks on some public nodes)
          continue;
        }
        for (const l of logs) {
          const inv = byRef.get(l.topics[1]);
          if (!inv || inv.status === "paid") continue;
          await settleLogs(inv, [l], l.transactionHash, (await provider.getBlock(l.blockNumber)).timestamp).catch(() => {});
        }
        from = to + 1;
        await store.set(STATE, { id: STATE, block: to }); // what was read stays read if a later piece fails
      }
      if (latest >= 0) await store.set(STATE, { id: STATE, block: latest });
    })()
      .catch((e) => console.error("[coin-checkout] watch:", e.message))
      .finally(() => {
        scanning = null;
      });
    return scanning;
  }
  function watch(everyMs) {
    tick();
    const t = setInterval(tick, everyMs || 15000);
    if (t.unref) t.unref();
    return () => clearInterval(t);
  }

  const readJson = (req) =>
    new Promise((resolve, reject) => {
      if (req.body && typeof req.body === "object") return resolve(req.body);
      let raw = "";
      req.on("data", (c) => {
        raw += c;
        if (raw.length > 10000) reject(new CoinCheckoutError("too_large", "Request too large", 413));
      });
      req.on("end", () => {
        try {
          resolve(raw ? JSON.parse(raw) : {});
        } catch (e) {
          reject(new CoinCheckoutError("bad_json", "Malformed JSON"));
        }
      });
      req.on("error", reject);
    });

  /**
   * A Node HTTP handler (mount it under a path).
   *   GET  /invoice/:id   the invoice, and for each coin the amount to pay now and how
   *   POST /confirm       { invoiceId, txHash }: a transaction the buyer sent
   *   POST /submit        { invoiceId, symbol, payer, sig }: a signed transfer for the gas wallet to send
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
      const origin = req.headers && req.headers.origin;
      if (origin && (payOrigins === "*" || payOrigins.has(origin))) {
        res.setHeader("access-control-allow-origin", payOrigins === "*" ? "*" : origin);
        res.setHeader("vary", "Origin");
        if (req.method === "OPTIONS") {
          res.setHeader("access-control-allow-methods", "GET, POST");
          res.setHeader("access-control-allow-headers", "content-type");
          res.statusCode = 204;
          return res.end();
        }
      }
      const m = path.match(/^\/invoice\/([^/]+)$/);
      if (req.method === "GET" && m) return send(200, await quote(decodeURIComponent(m[1])));
      if (req.method === "POST" && limiter.over(req, "coin")) throw new CoinCheckoutError("too_many_requests", "Too many requests; try again in a minute", 429);
      const pub = (inv) => view(inv, []);
      if (req.method === "POST" && path === "/confirm") return send(200, pub(await confirm(await readJson(req))));
      if (req.method === "POST" && path === "/submit") return send(200, pub(await submit(await readJson(req))));
      if (next) return next();
      send(404, { error: { code: "not_found", message: "Not found" } });
    } catch (e) {
      const known = e instanceof CoinCheckoutError || e.name === "RateError";
      if (!known) console.error("[coin-checkout]", e);
      send(known ? e.status || 400 : 500, { error: { code: known ? e.code : "server_error", message: known ? e.message : "Server error" } });
    }
  }

  /** Every invoice as a payment, newest first (for the shop's own lists and books). */
  const payments = async () => (await store.list("civ_")).filter((x) => x && x.kind === "coin_invoice").sort((a, b) => b.createdAt - a.createdAt).map(present);

  return { createInvoice, quote, confirm, submit, accept, tick, watch, handler, get: load, payments, present, events: hooks };
}

module.exports = { createCoinCheckout, CoinCheckoutError };
