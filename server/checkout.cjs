// Checkout for a shop: invoices paid into the shop's own wallet. No escrow, no custody; 1 JPYC per payment (see PROJECT_FEE).
//
//   const { createCheckout } = require("yenrail/checkout");
//   const checkout = createCheckout({ rpcUrl, payee: SHOP_ADDRESS, gasWallet, onPaid });   // JPYC on Polygon unless you name another token
//   app.use("/pay", checkout.handler);                                  // line 1 (server)
//   const invoice = await checkout.createInvoice({ amount: "1200" });   // when the buyer reaches checkout
//   <div id="pay"></div> + Yenrail.checkoutButton("#pay", { endpoint: "/pay", invoice: invoice.id })   // line 2 (page)
//
// How the money moves: the buyer signs one EIP-3009 transfer (JPYC, USDC) from their wallet to `payee`. The amount,
// the recipient and a nonce derived from the invoice id are fixed by this server, so a signature for anything else
// fails on chain. Nobody but the buyer can move the buyer's tokens, and they land in the shop's wallet directly.
//
// Gas: with `gasWallet` (an ethers Signer holding a little of the chain's coin, never tokens) the server submits the
// signed transfer and the buyer pays nothing at all. Without it the buyer's wallet sends the transfer itself, and the
// server checks the transaction it reports.
//
// The server never trusts what the browser says: it builds the call from the invoice, and before marking an invoice
// paid it reads the transaction from the chain (call data and the token's own Transfer event).
const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const { ethers } = require("ethers");
const Yenrail = require("../sdk/yenrail.js");
const S = require("./shop-api.cjs");
const { createReceiving } = require("./receiving.cjs");
const { createLimiter } = require("./limit.cjs");
const { createEventLog } = require("./events.cjs");
const R = require("./receipt.cjs");

const TOKEN_ABI = [
  "function transferWithAuthorization(address from,address to,uint256 value,uint256 validAfter,uint256 validBefore,bytes32 nonce,uint8 v,bytes32 r,bytes32 s)",
  "function authorizationState(address authorizer,bytes32 nonce) view returns (bool)",
  "function balanceOf(address owner) view returns (uint256)",
  "event Transfer(address indexed from,address indexed to,uint256 value)",
];

const SPLITTER_ABI = [
  "function pay((address token,address payer,address payee,uint256 amount,bytes32 ref,address feeRecipient,uint256 fee) p,(uint256 validAfter,uint256 validBefore,uint8 v,bytes32 r,bytes32 s) a)",
  "event Paid(bytes32 indexed ref,address indexed payer,address indexed payee,address token,uint256 amount,address feeRecipient,uint256 feePaid)",
];

// The project's fee: 1 JPYC per payment, taken out of what the shop receives (the buyer pays the price, nothing more).
// It is what keeps this project maintained. It applies only when a PaySplitter is configured (`splitter`), the token
// is JPYC, and the chain is one listed here (Polygon). Test chains take none.
// A shop may pass its own `fee` and `feeRecipient` (for example a marketplace's commission), or `fee: "0"`.
// The project's fee per payment on Polygon (5 JPYC: it also pays for the gas the project's gas station sends to shops'
// gas wallets, server/gas-station.cjs), and the PaySplitter that carries it. Both contracts below sit at the
// same address on every chain they are deployed to (scripts/deploy-mainnet.cjs). A shop that names no splitter on
// Polygon gets this one; `splitter: null` turns it off, and a fee of the shop's own replaces the project's.
const JPYC_POLYGON = "0xE7C3D8C9a439feDe00D2600032D5dB0Be71C3c29";
const PROJECT_FEE = { symbol: "JPYC", amount: "5", recipient: "0xA20Ec6b08405c94c2Cd4A7846094d6e589971F8f", chains: [137], splitter: "0xe49916034ffe87Ad2F38CC651538297A2b91ED78", subscriptions: "0xE7202B97A214D82E5579272956fB80966B8E9CEc", gasStation: "https://129-203-133-221.sslip.io" }; // gasStation: the project's gas station (server/gas-station.cjs)
/** True for JPYC on a chain where the project takes its fee. */
const projectChain = (chainId, token) => PROJECT_FEE.chains.includes(Number(chainId)) && String(token || "").toLowerCase() === JPYC_POLYGON.toLowerCase();
const VERSION = require("../package.json").version;

class CheckoutError extends Error {
  constructor(code, message, status) {
    super(message);
    this.name = "CheckoutError";
    this.code = code;
    this.status = status || 400;
  }
}

const same = (a, b) => !!a && !!b && a.toLowerCase() === b.toLowerCase();

/** The EIP-3009 nonce of a split payment. Must match PaySplitter.nonceOf and the SDK's signSplit. */
const splitNonce = (payee, invoiceId, feeRecipient, feeRaw) =>
  ethers.keccak256(ethers.AbiCoder.defaultAbiCoder().encode(["address", "bytes32", "address", "uint256"], [payee, ethers.id(String(invoiceId)), feeRecipient, feeRaw]));

/** The EIP-3009 nonce of an invoice. Must match the SDK's signDirect: keccak256(refOf(invoiceId) ++ uint256(0)). */
const invoiceNonce = (invoiceId) => ethers.solidityPackedKeccak256(["bytes32", "uint256"], [ethers.id(String(invoiceId)), 0]);

/** A store kept in memory. Pass your own { get(id), set(id, invoice) } (async is fine) to keep invoices across restarts. */
function memoryStore() {
  const m = new Map();
  return { get: (id) => m.get(id) || null, set: (id, v) => void m.set(id, v), del: (id) => void m.delete(id), list: (prefix = "") => [...m.entries()].filter(([k]) => k.startsWith(prefix)).map(([, v]) => v) };
}

/**
 * @param {object} o
 * @param {string} [o.payee] the shop's wallet; every invoice is paid here (or give payeeKey)
 * @param {string} [o.payeeKey] the shop's extended public key (xpub, scripts/receiving-key.cjs): every invoice and payment link is paid to a new address, so buyers cannot see each other (docs/PRIVACY.md). The server can make addresses but never move their funds.
 *        createInvoice({ customer }) gives one customer one address of their own instead of one per order
 * @param {string[]} [o.formerPayeeKeys] xpubs used before payeeKey: their addresses stay in the lists, balances and webhooks
 * @param {string} [o.token] token address (EIP-3009: JPYC, USDC). Omit token, tokenName, tokenVersion and decimals to take JPYC on Polygon
 * @param {string} o.tokenName EIP-712 name of the token ("JPY Coin", "USD Coin")
 * @param {string} o.tokenVersion EIP-712 version of the token
 * @param {number} o.decimals token decimals
 * @param {number} o.chainId
 * @param {string} [o.rpcUrl] read access to the chain (or pass `provider`)
 * @param {import('ethers').Provider} [o.provider]
 * @param {import('ethers').Signer} [o.gasWallet] pays the gas so buyers pay nothing; holds the chain's coin only
 * @param {number} [o.confirmations] blocks to wait before an invoice counts as paid (default 5; 1 on a local test chain)
 * @param {(invoice:object)=>any} [o.onPaid] called once per invoice, after it is marked paid
 * @param {(invoice:object)=>any} [o.onReserved] called when a buyer who has no tokens yet signs ahead (see reserve). Hand goods over here only if you accept that the buyer may never fund the payment
 * @param {(address:string)=>Promise<boolean>} [o.screen] true if this payer must be refused (sanctions lists)
 * @param {{perMinute?:number,trustProxy?:boolean}} [o.rateLimit] public POSTs a client may make in a minute (default 120; server/limit.cjs)
 * @param {{get:Function,set:Function}} [o.store]
 * @param {string} [o.symbol] shown on the pay button ("JPYC")
 * @param {string} [o.splitter] a deployed PaySplitter. With it and a fee, the buyer's one signature pays the shop and the fee in one transaction
 * @param {string} [o.fee] fee per payment in token units, taken out of the invoice amount (default: the project fee, see PROJECT_FEE)
 * @param {string} [o.feeRecipient] who receives the fee
 * @param {string} [o.apiKey] turns on the shop's API (<mount>/v1/*, see docs/API.md) and its dashboard (<mount>/dashboard). At least 16 characters; keep it secret
 * @param {string} [o.readKey] a second key that can only read (for a screen in the shop, an accountant, a spreadsheet)
 * @param {boolean} [o.dashboard] false: the API without the dashboard page
 * @param {string[]} [o.apiOrigins] other sites whose pages may call the API from the browser ("https://my-dashboard.example")
 * @param {{url:string,secret:string}[]} [o.webhooks] endpoints told of payment.paid and payment.reserved, signed with their secret (see docs/API.md). Sent while watch() runs and right after a payment through this server
 * @param {number[]} [o.webhookRetryMs] waits between retries of a failed delivery
 * @param {(url: string) => Promise<boolean>} [o.webhookGuard] asked before every delivery; false refuses it (the hosted service checks the address is public)
 * @param {string|(()=>string)} [o.shopName] shown on the dashboard
 * @param {string[]} [o.formerPayees] wallets the shop was paid to before payee: their payments stay in the API
 * @param {(req:object)=>("full"|"read"|null)} [o.access] decide API access yourself instead of apiKey/readKey (a host that keeps its own keys and sessions)
 * @param {string} [o.explorer] a transaction page prefix ("https://polygonscan.com/tx/")
 * @param {string} [o.walletUrl] the passkey wallet's URL: payment links open it
 * @param {number} [o.fromBlock] the shop's payments are read on chain from this block (default: the last historyBlocks blocks)
 * @param {number} [o.historyBlocks] default 100000
 * @param {number} [o.logChunk] blocks per log query (default 5000; halved while the node refuses)
 * @param {string[]|"*"} [o.payOrigins] sites whose pages may call the public pay routes from the browser when this server is on another origin than the shop ("*": any site; the routes carry no key and no cookie)
 * @param {{name:string,registrationNumber?:string,address?:string,contact?:string}} [o.issuer] who issues receipts (Japan: the qualified invoice issuer number, T and 13 digits). See server/receipt.cjs
 * @param {"floor"|"round"|"ceil"} [o.taxRounding] how the consumption tax in a tax-included total is rounded (default floor)
 * @param {string} [o.chainName] shown on receipts ("Polygon")
 * @param {number} [o.verifyEveryMs] while watch() runs, check the store against the chain this often (default 1 hour; 0: never). Problems are sent as a shop.problem event and to onProblem
 * @param {(result:object)=>any} [o.onProblem] called when the scheduled check finds a problem
 * @param {string} [o.gasFloor] the gas wallet's balance (in the chain's coin, "0.5") under which health reports it low and a shop.gas_low event is sent, once a day
 * @param {number} [o.maxLagSeconds] health is not ok when the newest block is older than this (default 300; not checked on a local test chain)
 * @param {number} [o.eventKeepDays] events older than this are removed (default 90; needs a store with del)
 * @param {{wallet:string,notifyAt?:string,to?:string[]}} [o.redeem] back to yen through JPYC EX (JPYC only): wallet is the one registered at JPYC EX. The API prepares the exact transfer a booking there asks for; the wallet signs it. A redemption.ready event is sent once a day while it holds notifyAt (default "3000") or more. to: the only JPYC EX addresses allowed
 *
 * A store needs get(id) and set(id, value); list() (all values) makes the API show unpaid invoices and payment links too.
 */
function createCheckout(input) {
  // With no token given, the shop takes JPYC on Polygon: createCheckout({ payee, rpcUrl }) is enough.
  let o = input || {};
  if (!o.token) {
    const chainId = o.chainId ?? 137;
    o = Object.assign({ symbol: "JPYC" }, Yenrail.token(chainId, "JPYC"), o, { chainId });
  }
  if (!ethers.isAddress(o.token)) throw new CheckoutError("bad_config", "token must be an address");
  if (o.payee != null ? !ethers.isAddress(o.payee) : !o.payeeKey) throw new CheckoutError("bad_config", "payee must be an address (or give payeeKey)");
  if (o.splitter === undefined && projectChain(o.chainId, o.token)) o = Object.assign({}, o, { splitter: PROJECT_FEE.splitter });
  const formerPayees = (o.formerPayees || []).filter((a) => !same(a, o.payee));
  for (const a of formerPayees) if (!ethers.isAddress(a)) throw new CheckoutError("bad_config", "formerPayees must be addresses");
  if (!o.tokenName || !o.tokenVersion || o.decimals == null || o.chainId == null) throw new CheckoutError("bad_config", "tokenName, tokenVersion, decimals and chainId are required (Yenrail.token(chainId, symbol) gives them)");
  const provider = o.provider || (o.gasWallet && o.gasWallet.provider) || new ethers.JsonRpcProvider(o.rpcUrl, Number(o.chainId), { staticNetwork: true, cacheTimeout: -1 }); // no result cache: balances and the gas wallet's count are read fresh
  const iface = new ethers.Interface(TOKEN_ABI);
  const tokenRead = new ethers.Contract(o.token, TOKEN_ABI, provider);
  const tokenWrite = o.gasWallet ? new ethers.Contract(o.token, TOKEN_ABI, o.gasWallet) : null;
  // The fee and who gets it. Without a splitter there is no fee: the token's own transfer pays the shop in full.
  let feeRaw = 0n;
  let feeRecipient = null;
  if (o.splitter != null) {
    if (!ethers.isAddress(o.splitter)) throw new CheckoutError("bad_config", "splitter must be an address");
    const useProject = o.fee === undefined && o.symbol === PROJECT_FEE.symbol && !!PROJECT_FEE.recipient && PROJECT_FEE.chains.includes(Number(o.chainId));
    feeRaw = ethers.parseUnits(String(useProject ? PROJECT_FEE.amount : o.fee ?? "0"), o.decimals);
    feeRecipient = useProject ? PROJECT_FEE.recipient : o.feeRecipient;
    if (feeRaw < 0n || (feeRaw > 0n && !ethers.isAddress(feeRecipient))) throw new CheckoutError("bad_config", "a fee needs a feeRecipient address");
  } else if (o.fee != null && ethers.parseUnits(String(o.fee), o.decimals) > 0n) {
    throw new CheckoutError("bad_config", "a fee needs a splitter (a deployed PaySplitter)");
  }
  for (const k of ["apiKey", "readKey", "registerKey"]) for (const x of o[k] == null ? [] : Array.isArray(o[k]) ? o[k] : [o[k]]) if (typeof x !== "string" || x.length < 16) throw new CheckoutError("bad_config", `${k} must be a string of at least 16 characters (or a list of them while you change it)`);
  if (o.apiKey && o.readKey && [].concat(o.apiKey).some((k) => [].concat(o.readKey).includes(k))) throw new CheckoutError("bad_config", "readKey must differ from apiKey");
  if (o.dashboardKey != null) throw new CheckoutError("bad_config", "dashboardKey is now apiKey");
  const origins = new Set();
  for (const x of o.apiOrigins || []) {
    let ok = false;
    try {
      ok = new URL(x).origin === x;
    } catch (e) { /* not a URL */ }
    if (!ok) throw new CheckoutError("bad_config", `apiOrigins takes origins such as https://shop.example (got ${x})`);
    origins.add(x);
  }
  let endpoints;
  try {
    endpoints = S.checkEndpoints(o.webhooks);
  } catch (e) {
    throw new CheckoutError("bad_config", e.message);
  }
  const split = feeRaw > 0n; // one signature to the splitter; otherwise the token's own transfer
  // Whose fee counts as a fee. PaySplitter lets whoever signs a payment name any fee and any fee recipient, so a payer
  // could name themselves and take nearly all of it back. A fee to anyone but these (the configured recipient, this
  // shop's gas wallet when it relays payment links, and o.relays) is money that did not reach the shop.
  for (const a of o.relays || []) if (!ethers.isAddress(a)) throw new CheckoutError("bad_config", "relays must be addresses (the relays whose fee this shop accepts on payment links)");
  const feeTakers = new Set([feeRecipient, o.gasWallet && o.gasWallet.address, ...(o.relays || [])].filter(Boolean).map((a) => String(a).toLowerCase()));
  const splitterI = new ethers.Interface(SPLITTER_ABI);
  const splitterWrite = split && o.gasWallet ? new ethers.Contract(o.splitter, SPLITTER_ABI, o.gasWallet) : null;
  const store0 = o.store || memoryStore();
  let ledgerMemo = null; // the payments as last gathered, for a second (see ledger)
  const store = {
    get: (id) => store0.get(id),
    set: async (id, v) => {
      await store0.set(id, v);
      ledgerMemo = null;
    },
    list: store0.list ? (prefix) => store0.list(prefix) : undefined,
    del: store0.del ? (id) => store0.del(id) : undefined,
  };
  /** Everything in the store whose id starts with prefix (the prefix is a hint a database can use; it is checked here too). */
  const listOf = async (prefix) => (store0.list ? (await store0.list(prefix)).filter((x) => x && typeof x.id === "string" && x.id.startsWith(prefix)) : []);
  let issuer;
  try {
    issuer = R.checkIssuer(o.issuer);
    R.taxOf({ amount: "1" }, o.decimals, o.taxRounding || "floor");
  } catch (e) {
    throw new CheckoutError("bad_config", e.message);
  }
  const payOrigins = o.payOrigins === "*" ? "*" : new Set();
  if (payOrigins !== "*") {
    for (const x of o.payOrigins || []) {
      let ok = false;
      try {
        ok = new URL(x).origin === x;
      } catch (e) { /* not a URL */ }
      if (!ok) throw new CheckoutError("bad_config", `payOrigins takes origins such as https://shop.example, or "*" (got ${x})`);
      payOrigins.add(x);
    }
  }

  if (o.redeem != null) {
    const r = o.redeem;
    if (o.symbol !== "JPYC") throw new CheckoutError("bad_config", "redeem is for JPYC (JPYC EX pays yen for JPYC only)");
    if (!r || !ethers.isAddress(r.wallet)) throw new CheckoutError("bad_config", "redeem.wallet must be the wallet registered at JPYC EX");
    if (r.to != null && (!Array.isArray(r.to) || !r.to.length || r.to.some((a) => !ethers.isAddress(a)))) throw new CheckoutError("bad_config", "redeem.to must be a list of addresses");
    const n = String(r.notifyAt == null ? "3000" : r.notifyAt);
    if (!/^[0-9]{1,9}$/.test(n)) throw new CheckoutError("bad_config", "redeem.notifyAt must be whole yen");
    o = Object.assign({}, o, { redeem: { wallet: ethers.getAddress(r.wallet), to: r.to ? r.to.map((a) => ethers.getAddress(a)) : null, notifyAt: n } });
  }  const counters = { invoices: 0, paid: 0, rejected: 0, refunds: 0, redemptions: 0, rpcErrors: 0 };
  let lastVerify = null; // { at, checked, problems, fixed } of the last scheduled or asked-for check
  let receiving;
  const limiter = createLimiter(o.rateLimit || {});
  let formerReceiving = [];
  try {
    receiving = o.payeeKey ? createReceiving(o.payeeKey, store0) : null;
    formerReceiving = (o.formerPayeeKeys || []).filter((k) => k && k !== o.payeeKey).map((k) => createReceiving(k, store0));
  } catch (e) {
    throw new CheckoutError("bad_config", e.message);
  }
  /** Where this invoice or link is paid: its own address with payeeKey, else the shop's one wallet. */
  const payeeOf = (x) => (x && x.payee) || o.payee;
  /** A payer may not be the shop itself (any of its addresses). */
  const isShop = (a, x) => same(a, o.payee) || same(a, payeeOf(x));
  // A local test chain settles at once; on a public chain wait a few blocks before goods are handed over.
  const confirmations = o.confirmations ?? (Number(o.chainId) === 31337 ? 1 : 5);
  const busy = new Set(); // invoices with a submission in flight
  const reserved = new Set(); // invoices signed ahead, waiting for the payer's tokens to arrive
  let reservedLoaded = false; // after a restart the store still knows them
  const tokenDomain = { name: o.tokenName, version: String(o.tokenVersion), chainId: Number(o.chainId), verifyingContract: o.token };
  const AUTH_FIELDS = [
    { name: "from", type: "address" }, { name: "to", type: "address" }, { name: "value", type: "uint256" },
    { name: "validAfter", type: "uint256" }, { name: "validBefore", type: "uint256" }, { name: "nonce", type: "bytes32" },
  ];
  const chainNow = async () => (await provider.getBlock("latest")).timestamp;
  let queue = Promise.resolve(); // the gas wallet sends one transaction at a time

  const load = async (id) => {
    const inv = typeof id === "string" && /^inv_[0-9a-f]{32}$/.test(id) ? await store.get(id) : null;
    if (!inv) throw new CheckoutError("no_invoice", "Unknown invoice", 404);
    return inv;
  };

  /** What the browser may see: everything it needs to sign, nothing else. */
  const publicView = (inv) => ({
    id: inv.id, amount: inv.amount, memo: inv.memo, status: inv.status, expiresAt: inv.expiresAt, txHash: inv.txHash || null,
    sending: inv.status !== "paid" && inv.sentTx ? inv.sentTx : null, // sent, not yet read back from the chain
    payee: payeeOf(inv), token: o.token, tokenName: o.tokenName, tokenVersion: o.tokenVersion, decimals: o.decimals, chainId: Number(o.chainId),
    symbol: o.symbol || "", gasless: !!o.gasWallet,
    // a buyer with no tokens yet may sign now; the payment runs by itself when the tokens arrive
    reservable: !!o.gasWallet, reservedUntil: inv.reservation ? Math.min(Number(inv.reservation.validBefore) * 1000, inv.expiresAt) : null,
    // set only when the payment goes through the splitter (the fee comes out of `amount`)
    splitter: split ? o.splitter : null, fee: split ? ethers.formatUnits(feeRaw, o.decimals).replace(/\.0$/, "") : null, feeRecipient: split ? feeRecipient : null,
  });

  /** input: { amount (a decimal string in token units), orderId?, memo?, expiresInMinutes? (default 1440: a first-time buyer needs time to get the token) } */
  async function createInvoice(input) {
    input = input || {};
    let raw;
    let tax = null;
    try {
      ({ total: raw, tax } = R.taxOf(input, o.decimals, o.taxRounding || "floor"));
    } catch (e) {
      throw new CheckoutError(e.code || "bad_amount", e.message);
    }
    let metadata = null;
    if (input.metadata != null) {
      const entries = typeof input.metadata === "object" && !Array.isArray(input.metadata) ? Object.entries(input.metadata) : null;
      if (!entries || entries.length > 20 || entries.some(([k, v]) => k.length > 40 || typeof v !== "string" || v.length > 500)) throw new CheckoutError("bad_request", "metadata takes up to 20 keys (40 characters) with string values (500 characters)");
      metadata = Object.fromEntries(entries);
    }
    if (raw <= feeRaw) throw new CheckoutError("bad_amount", "The amount must be more than the fee");
    const id = "inv_" + crypto.randomBytes(16).toString("hex");
    if (input.customer != null && !receiving) throw new CheckoutError("bad_request", "customer needs payeeKey (an address per customer)");
    let fresh = null;
    try {
      fresh = receiving ? await (input.customer != null ? receiving.forCustomer(input.customer) : receiving.take()) : null;
    } catch (e) {
      throw new CheckoutError("bad_request", e.message);
    }
    const payee = fresh ? fresh.address : o.payee;
    const inv = {
      id, amount: ethers.formatUnits(raw, o.decimals).replace(/\.0$/, ""), orderId: input.orderId ?? null, memo: input.memo ? String(input.memo).slice(0, 140) : "",
      status: "open", createdAt: Date.now(), expiresAt: Date.now() + Math.round((input.expiresInMinutes ?? 1440) * 60000),
      nonce: split ? splitNonce(payee, id, feeRecipient, feeRaw) : invoiceNonce(id), payer: null, txHash: null, paidAt: null,
      payee, payeeIndex: fresh ? fresh.index : null, tax, metadata,
    };
    await store.set(id, inv);
    counters.invoices++;
    return inv;
  }

  /**
   * Read a transaction from the chain and decide whether it pays this invoice: a successful call to the token's
   * transferWithAuthorization with this invoice's recipient, amount and nonce, and the token's Transfer event for it.
   */
  async function checkTx(inv, txHash, strictPayer) {
    if (!/^0x[0-9a-fA-F]{64}$/.test(String(txHash))) throw new CheckoutError("bad_tx", "Malformed transaction hash");
    const [tx, receipt] = await Promise.all([provider.getTransaction(txHash), provider.getTransactionReceipt(txHash)]);
    if (!tx || !receipt) return { ok: false, reason: "not_found" };
    if (receipt.status !== 1) return { ok: false, reason: "failed" };
    const want = ethers.parseUnits(inv.amount, o.decimals);
    const deepEnough = async () => confirmations <= 1 || (await provider.getBlockNumber()) - receipt.blockNumber + 1 >= confirmations;
    if (split) {
      // The splitter's own record of the payment: this invoice's reference, this shop, this token, this amount.
      // Only the splitter can emit it, and it emits it only after the tokens have moved.
      const ref = ethers.id(inv.id);
      for (const l of receipt.logs) {
        if (!same(l.address, o.splitter)) continue;
        let ev;
        try {
          ev = splitterI.parseLog(l);
        } catch (e) {
          continue;
        }
        if (!ev || ev.name !== "Paid" || ev.args.ref !== ref) continue;
        if (!same(ev.args.payee, payeeOf(inv)) || !same(ev.args.token, o.token) || ev.args.amount !== want) return { ok: false, reason: "terms_mismatch" };
        // the fee is the payer's to name on chain: one above this shop's, or to someone else, was not paid to the shop
        if (ev.args.feePaid > feeRaw || (ev.args.feePaid > 0n && !same(ev.args.feeRecipient, feeRecipient))) return { ok: false, reason: "fee_mismatch" };
        if (strictPayer && inv.payer && !same(ev.args.payer, inv.payer)) return { ok: false, reason: "payer_mismatch" };
        if (!(await deepEnough())) return { ok: false, reason: "confirmations", pending: true };
        return { ok: true, payer: ethers.getAddress(ev.args.payer), feePaid: ethers.formatUnits(ev.args.feePaid, o.decimals).replace(/\.0$/, "") };
      }
      return { ok: false, reason: "no_paid_event" };
    }
    if (!same(tx.to, o.token)) return { ok: false, reason: "not_token" };
    let call;
    try {
      call = iface.parseTransaction({ data: tx.data });
    } catch (e) {
      return { ok: false, reason: "not_transfer" };
    }
    if (!call || call.name !== "transferWithAuthorization") return { ok: false, reason: "not_transfer" };
    const [from, to, value, , , nonce] = call.args;
    if (!same(to, payeeOf(inv)) || value !== want || nonce.toLowerCase() !== inv.nonce.toLowerCase()) return { ok: false, reason: "terms_mismatch" };
    // a reservation names a payer, but anyone may pay an invoice: only a payment this server sent must be that payer's
    if (strictPayer && inv.payer && !same(from, inv.payer)) return { ok: false, reason: "payer_mismatch" };
    const topic = iface.getEvent("Transfer").topicHash;
    const credited = receipt.logs.some((l) => same(l.address, o.token) && l.topics[0] === topic && same(ethers.dataSlice(l.topics[1], 12), from) && same(ethers.dataSlice(l.topics[2], 12), payeeOf(inv)) && BigInt(l.data) === want);
    if (!credited) return { ok: false, reason: "no_transfer_event" };
    if (!(await deepEnough())) return { ok: false, reason: "confirmations", pending: true };
    return { ok: true, payer: ethers.getAddress(from), feePaid: "0" };
  }

  async function markPaid(inv, txHash, payer, feePaid) {
    if (inv.status === "paid") return inv;
    Object.assign(inv, { status: "paid", txHash, payer, feePaid: feePaid || "0", paidAt: Date.now(), reservation: null });
    reserved.delete(inv.id);
    await store.set(inv.id, inv);
    counters.paid++;
    if (o.onPaid) await o.onPaid(inv);
    // through the splitter the payment is on chain, where the webhook pump finds it; otherwise it is told from here
    if (hooks) split ? pumpWebhooks() : emit(paymentEvent("payment.paid", invoiceRow(inv)));
    return inv;
  }

  /** The gas wallet submits the buyer's signed transfer. body: { invoiceId, payer, validBefore, sig: { v, r, s } } */
  async function submit(body) {
    if (!tokenWrite) throw new CheckoutError("no_gas_wallet", "This shop does not submit transfers; send it from your wallet");
    const inv = await load(body.invoiceId);
    if (inv.status === "paid") return inv;
    if (inv.status === "cancelled") throw new CheckoutError("cancelled", "The invoice was cancelled", 409);
    if (Date.now() > inv.expiresAt) throw new CheckoutError("expired", "The invoice has expired");
    if (!ethers.isAddress(body.payer)) throw new CheckoutError("bad_payer", "Malformed payer address");
    if (isShop(body.payer, inv)) throw new CheckoutError("bad_payer", "The shop cannot pay itself");
    if (o.screen && (await o.screen(body.payer))) throw new CheckoutError("refused", "This wallet cannot pay here");
    let validBefore;
    try {
      validBefore = BigInt(body.validBefore);
    } catch (e) {
      throw new CheckoutError("rejected", "Malformed signature");
    }
    return execute(inv, body.payer, validBefore, body.sig || {});
  }

  // Once a transaction is sent, a node may fail to answer about it (a limit, a timeout, a node switched off) although
  // it is on its way. Asking again for a while, instead of reporting a failure, keeps a payment that went through
  // from looking like one that did not (seen on Polygon on 2026-12-14: paid on chain, "refused" on the buyer's screen).
  const sentTries = Math.max(1, Math.floor(o.sentTries ?? 45));
  const sentWaitMs = o.sentWaitMs ?? 2000;
  const pause = (ms) => new Promise((ok) => setTimeout(ok, ms));
  async function untilMined(read, tries = sentTries) {
    let last = { ok: false, reason: "unreachable" };
    for (let i = 0; i < tries; i++) {
      try {
        const r = await read();
        if (r.ok || !(r.reason === "not_found" || r.pending)) return r;
        last = r;
      } catch (e) {
        if (e instanceof CheckoutError) throw e;
        last = { ok: false, reason: "unreachable" };
      }
      if (i < tries - 1) await pause(sentWaitMs);
    }
    return Object.assign({}, last, { ok: false, pending: true });
  }
  /** A payment this server sent for the invoice: paid (the invoice), still on its way (null), or failed (throws, and forgets it). */
  async function finishSent(inv, txHash, tries) {
    const r = await untilMined(() => checkTx(inv, txHash, true), tries);
    if (r.ok) return markPaid(inv, txHash, r.payer, r.feePaid);
    if (r.pending) return null;
    inv.sentTx = null;
    await store.set(inv.id, inv);
    throw new CheckoutError("not_paid", "The transaction did not pay the invoice: " + r.reason, 502);
  }

  /** Send a signed payment from the gas wallet, read it back from the chain, and mark the invoice paid. */
  async function execute(inv, payer, validBefore, sig) {
    if (busy.has(inv.id)) throw new CheckoutError("in_progress", "A payment for this invoice is already being sent", 409);
    busy.add(inv.id);
    try {
      // sent before (the reply was lost on the way): that transaction is the payment; never send a second one for it
      if (inv.sentTx) {
        const done = await finishSent(inv, inv.sentTx);
        if (done) return done;
        throw new CheckoutError("pending", "The payment was sent and is waiting for the chain: " + inv.sentTx, 409);
      }
      // Everything except the signature comes from the invoice. A signature for any other recipient, amount or nonce fails here.
      const value = ethers.parseUnits(inv.amount, o.decimals);
      const fn = split ? splitterWrite.pay : tokenWrite.transferWithAuthorization;
      const args = split
        ? [{ token: o.token, payer, payee: payeeOf(inv), amount: value, ref: ethers.id(inv.id), feeRecipient, fee: feeRaw }, { validAfter: 0, validBefore, v: sig.v, r: sig.r, s: sig.s }]
        : [payer, payeeOf(inv), value, 0, validBefore, inv.nonce, sig.v, sig.r, sig.s];
      try {
        await fn.staticCall(...args);
      } catch (e) {
        counters.rejected++;
        throw new CheckoutError("rejected", "The token refused the payment (signature, balance or expiry)");
      }
      const run = queue.then(async () => (await fn(...args)).hash);
      queue = run.catch(() => {});
      const txHash = await run;
      inv.payer = ethers.getAddress(payer);
      inv.sentTx = txHash;
      await store.set(inv.id, inv);
      const done = await finishSent(inv, txHash);
      if (done) return done;
      throw new CheckoutError("pending", "The payment was sent and is waiting for the chain: " + txHash, 409);
    } finally {
      busy.delete(inv.id);
    }
  }

  /** Who signed this invoice's authorization. Checked off chain, so it works before the payer holds any tokens. */
  function signerOf(inv, payer, validBefore, sig) {
    const type = split ? "ReceiveWithAuthorization" : "TransferWithAuthorization";
    const message = { from: payer, to: split ? o.splitter : payeeOf(inv), value: ethers.parseUnits(inv.amount, o.decimals), validAfter: 0, validBefore, nonce: inv.nonce };
    try {
      return ethers.verifyTypedData(tokenDomain, { [type]: AUTH_FIELDS }, message, ethers.Signature.from({ v: sig.v, r: sig.r, s: sig.s }));
    } catch (e) {
      return null;
    }
  }

  /**
   * Sign now, pay when the tokens arrive. A buyer who has no tokens yet signs the same authorization as for an
   * immediate payment; the server keeps it and sends it once the buyer's balance covers the invoice (see settle).
   * The signature can only ever pay this shop this amount, so keeping it is harmless. Nobody advances any money:
   * until the tokens arrive the shop holds a promise, not a payment. body: { invoiceId, payer, validBefore, sig }
   */
  async function reserve(body) {
    if (!tokenWrite) throw new CheckoutError("no_gas_wallet", "Signing ahead needs the shop's gas wallet");
    const inv = await load(body.invoiceId);
    if (inv.status === "paid") return inv;
    if (inv.status === "cancelled") throw new CheckoutError("cancelled", "The invoice was cancelled", 409);
    if (Date.now() > inv.expiresAt) throw new CheckoutError("expired", "The invoice has expired");
    if (!ethers.isAddress(body.payer) || isShop(body.payer, inv)) throw new CheckoutError("bad_payer", "Malformed payer address");
    if (o.screen && (await o.screen(body.payer))) throw new CheckoutError("refused", "This wallet cannot pay here");
    const sig = body.sig || {};
    let validBefore;
    try {
      validBefore = BigInt(body.validBefore);
    } catch (e) {
      throw new CheckoutError("rejected", "Malformed signature");
    }
    if (validBefore <= BigInt(await chainNow()) + 60n) throw new CheckoutError("expired", "The signature expires too soon");
    if (!same(signerOf(inv, body.payer, validBefore, sig), body.payer)) throw new CheckoutError("rejected", "The signature does not match this invoice");
    if (await tokenRead.authorizationState(body.payer, inv.nonce)) throw new CheckoutError("rejected", "The signature is already used or cancelled");
    Object.assign(inv, { status: "reserved", reservedAt: Date.now(), payer: ethers.getAddress(body.payer), reservation: { validBefore: validBefore.toString(), sig: { v: Number(sig.v), r: sig.r, s: sig.s } } });
    await store.set(inv.id, inv);
    reserved.add(inv.id);
    if (o.onReserved) await o.onReserved(inv);
    if (hooks) emit(paymentEvent("payment.reserved", invoiceRow(inv)));
    return settle(inv.id); // the tokens may already be there
  }

  /** A reserved invoice: pay it if the buyer's tokens have arrived; drop the reservation if it lapsed or was cancelled. */
  async function settle(id) {
    const inv = await load(id);
    if (inv.status === "open" && inv.sentTx && !busy.has(inv.id)) {
      try {
        return (await finishSent(inv, inv.sentTx, 1)) || inv;
      } catch (e) {
        return inv; // it failed on chain: the invoice is open again (finishSent forgot the transaction)
      }
    }
    if (inv.status !== "reserved" || !inv.reservation) return inv;
    reserved.add(inv.id);
    const { validBefore, sig } = inv.reservation;
    const lapse = async () => {
      Object.assign(inv, { status: "open", reservation: null, payer: null });
      reserved.delete(inv.id);
      await store.set(inv.id, inv);
      return inv;
    };
    if (Date.now() > inv.expiresAt || BigInt(await chainNow()) >= BigInt(validBefore)) return lapse();
    if (await tokenRead.authorizationState(inv.payer, inv.nonce)) return lapse(); // the buyer cancelled it
    if ((await tokenRead.balanceOf(inv.payer)) < ethers.parseUnits(inv.amount, o.decimals)) return inv;
    try {
      return await execute(inv, inv.payer, BigInt(validBefore), sig);
    } catch (e) {
      if (e instanceof CheckoutError && (e.code === "rejected" || e.code === "in_progress" || e.code === "pending")) return inv; // try again later
      throw e;
    }
  }

  /** Try every reservation this process knows of. After a restart, call settle(id) for the reserved invoices in your store. */
  async function settlePending() {
    if (!reservedLoaded && store.list) {
      reservedLoaded = true;
      try {
        for (const x of await store.list()) if (x && typeof x.id === "string" && x.id.startsWith("inv_") && x.status === "reserved") reserved.add(x.id);
      } catch (e) {
        reservedLoaded = false;
      }
    }
    for (const id of [...reserved]) {
      try {
        await settle(id);
      } catch (e) {
        console.error("[checkout] settle", id, e);
      }
    }
  }

  /** One round of what watch() does: settle signed-ahead payments, send webhooks for new payments on chain. */
  async function tick() {
    await settlePending();
    if (hooks && o.splitter) await pumpWebhooks();
    await housekeeping();
  }

  // What watch() does besides paying: take up webhook deliveries still owed, check the store against the chain on a
  // schedule, warn when the gas wallet runs low, and drop idempotency records after a day.
  const keep = { verifyAt: 0, gasAt: 0, sweptAt: 0, redeemAt: 0, running: null };
  function housekeeping() {
    if (keep.running) return keep.running;
    keep.running = (async () => {
      const t = Date.now();
      if (hooks) await hooks.resume();
      const every = o.verifyEveryMs == null ? 3600000 : Number(o.verifyEveryMs);
      if (every > 0 && t - keep.verifyAt >= every) {
        keep.verifyAt = t;
        const v = await api.verify();
        if (v.problems.length) {
          if (hooks) emit({ object: "event", id: S.eventId("shop.problem", v.problems.map((p) => p.invoiceId + ":" + p.problem).sort().join(",")), type: "shop.problem", createdAt: new Date().toISOString(), data: v });
          if (o.onProblem) await o.onProblem(v);
        }
      }
      if (o.gasFloor != null && o.gasWallet && t - keep.gasAt >= 300000) {
        keep.gasAt = t;
        const address = await o.gasWallet.getAddress();
        const balance = await provider.getBalance(address);
        if (balance < ethers.parseEther(String(o.gasFloor)) && hooks) emit({ object: "event", id: S.eventId("shop.gas_low", new Date(t).toISOString().slice(0, 10)), type: "shop.gas_low", createdAt: new Date().toISOString(), data: { object: "gas", address, balance: ethers.formatEther(balance), floor: String(o.gasFloor) } });
      }
      if (o.redeem && hooks && store0.list && t - keep.redeemAt >= 300000) {
        keep.redeemAt = t;
        const r = await redeemable();
        if (r.ready) emit({ object: "event", id: S.eventId("redemption.ready", new Date(t).toISOString().slice(0, 10)), type: "redemption.ready", createdAt: new Date().toISOString(), data: r });
      }
      if (store0.del && store0.list && t - keep.sweptAt >= 3600000) {
        keep.sweptAt = t;
        for (const x of await listOf("idem_")) if (t - x.at > IDEM_MS) await store0.del(x.id);
        if (hooks) await hooks.prune();
      }
    })()
      .catch((e) => console.error("[checkout] housekeeping:", e.message))
      .finally(() => {
        keep.running = null;
      });
    return keep.running;
  }

  /** Call settlePending on a timer. Returns a function that stops it. */
  function watch(everyMs) {
    if (hooks && o.splitter) pumpWebhooks();
    housekeeping();
    const t = setInterval(() => {
      settlePending();
      if (hooks && o.splitter) pumpWebhooks();
      housekeeping();
    }, everyMs || 15000);
    if (t.unref) t.unref();
    return () => clearInterval(t);
  }

  /** The buyer sent the transfer from their own wallet and reports the hash. body: { invoiceId, txHash } */
  async function confirm(body) {
    const inv = await load(body.invoiceId);
    if (inv.status === "paid") return inv;
    const r = await checkTx(inv, body.txHash);
    if (!r.ok) throw new CheckoutError(r.pending ? "pending" : "not_paid", r.pending ? "Waiting for confirmations" : "The transaction does not pay this invoice: " + r.reason, r.pending ? 409 : 400);
    return markPaid(inv, body.txHash, r.payer, r.feePaid);
  }

  /** Server side, for a page reload or a lost response: has this invoice been paid? Needs the payer if no hash is known. */
  async function status(id) {
    const inv = await load(id);
    if (inv.status !== "paid" && inv.txHash == null && inv.payer) {
      // the authorization was used; the transfer it carried can only be this invoice's (the token checked the signature)
      if (await tokenRead.authorizationState(inv.payer, inv.nonce)) inv.status = "used_unconfirmed";
    }
    return inv;
  }

  // ───────── The shop's payments, for its API and dashboard ─────────
  // Paid payments come from the chain (the splitter's Paid events to this shop), so a payment made through any page,
  // link or server shows up, and a lost database loses no sales. The store adds what the chain does not carry: order
  // numbers, descriptions, and invoices not paid yet.
  const paidTopic = splitterI.getEvent("Paid").topicHash;
  const fixedPayees = [o.payee, ...formerPayees].filter(Boolean);
  /** Every receiving address of the current and former keys ("used": handed out; "known": plus the gap). */
  const receivingAddresses = async (which) => (await Promise.all([receiving, ...formerReceiving].filter(Boolean).map((r) => r[which]()))).flat();
  /** The shop's receiving addresses, as log topics, in groups a node accepts in one query. */
  const payeeTopicGroups = async () => {
    const all = [...new Set([...fixedPayees, ...(await receivingAddresses("known"))])].map((a) => ethers.zeroPadValue(a, 32));
    const groups = [];
    for (let i = 0; i < all.length; i += 100) groups.push(all.slice(i, i + 100));
    return groups;
  };
  const scan = { next: null, rows: [], chunk: Math.max(1, Math.floor(o.logChunk || 5000)) };
  const blockTimes = new Map();
  let scanning = null;
  const blockTime = async (n) => {
    if (!blockTimes.has(n)) blockTimes.set(n, (await provider.getBlock(n)).timestamp * 1000);
    return blockTimes.get(n);
  };
  function scanPaid() {
    if (!o.splitter) return Promise.resolve([]);
    if (!scanning) {
      scanning = (async () => {
        const latest = (await provider.getBlockNumber()) - (confirmations - 1); // only blocks deep enough to keep
        if (scan.next == null) scan.next = o.fromBlock != null ? Number(o.fromBlock) : Math.max(0, latest - (o.historyBlocks ?? 100000));
        while (scan.next <= latest) {
          const to = Math.min(latest, scan.next + scan.chunk - 1);
          let logs = [];
          try {
            for (const g of await payeeTopicGroups()) logs.push(...(await provider.getLogs({ address: o.splitter, fromBlock: scan.next, toBlock: to, topics: [paidTopic, null, null, g.length === 1 ? g[0] : g] })));
            logs.sort((a, b) => a.blockNumber - b.blockNumber || a.index - b.index);
          } catch (e) {
            if (scan.chunk === 1) throw e;
            scan.chunk = Math.max(1, Math.floor(scan.chunk / 2)); // the node limits the range
            continue;
          }
          for (const l of logs) {
            const ev = splitterI.parseLog(l);
            if (!ev || !same(ev.args.token, o.token)) continue;
            // a fee to someone this shop does not know is not a fee: the payment is what reached the shop
            const known = ev.args.feePaid === 0n || feeTakers.has(String(ev.args.feeRecipient).toLowerCase());
            scan.rows.push({ ref: ev.args.ref, payer: ethers.getAddress(ev.args.payer), payee: ethers.getAddress(ev.args.payee), amount: known ? ev.args.amount : ev.args.amount - ev.args.feePaid, fee: known ? ev.args.feePaid : 0n, txHash: l.transactionHash, blockNumber: l.blockNumber, logIndex: l.index, at: await blockTime(l.blockNumber) });
          }
          scan.next = to + 1;
        }
        return scan.rows;
      })().finally(() => {
        scanning = null;
      });
    }
    return scanning;
  }

  const units = (s) => ethers.parseUnits(String(s || "0"), o.decimals);
  const human = (v) => {
    const s = ethers.formatUnits(v, o.decimals);
    return s.endsWith(".0") ? s.slice(0, -2) : s;
  };
  const linkUrl = (l) => `${String(o.walletUrl).replace(/#.*$/, "")}#pay?to=${payeeOf(l)}&amount=${l.amount}&memo=${encodeURIComponent(l.memo || "")}&id=${l.id}`;
  const linkRefCache = new Map();
  // the wallet gives the n-th payment from one payer through one link the reference id#n (see wallet/core.js linkRef)
  const linkRefs = (id) => {
    if (!linkRefCache.has(id)) linkRefCache.set(id, Array.from({ length: 20 }, (_, n) => ethers.id(n ? `${id}#${n}` : id)));
    return linkRefCache.get(id);
  };
  const TEST_CHAINS = new Set([31337, 1337, 80002, 11155111, 84532, 421614, 11155420]);
  const shopView = { decimals: Number(o.decimals), symbol: o.symbol || "", explorer: o.explorer || null };
  const linkInfo = (l) => ({ id: l.id, memo: l.memo || "", createdAt: l.createdAt });
  const whenOf = (r) => r.paidAt || r.reservedAt || r.createdAt || 0;

  /** An invoice as a payment, from the store alone. */
  function invoiceRow(inv, now = Date.now()) {
    const status = inv.status === "paid" ? "paid" : inv.status === "cancelled" ? "cancelled" : now > inv.expiresAt ? "expired" : inv.status === "reserved" ? "reserved" : "open";
    return {
      id: inv.id, status, source: "invoice", amount: units(inv.amount), fee: status === "paid" ? units(inv.feePaid) : feeRaw,
      payer: inv.payer || null, payee: payeeOf(inv), orderId: inv.orderId ?? null, memo: inv.memo || "", invoiceId: inv.id, link: null, metadata: inv.metadata || null, refunded: 0n,
      createdAt: inv.createdAt, reservedAt: inv.reservedAt || null, paidAt: status === "paid" ? inv.paidAt : null, expiresAt: inv.expiresAt,
      txHash: inv.txHash || null, blockNumber: null, logIndex: null, ref: ethers.id(inv.id),
    };
  }

  /** Every payment (paid, signed ahead, open, expired), newest first, and the payment links. Gathered at most once a second. */
  function ledger() {
    if (ledgerMemo && Date.now() - ledgerMemo.at < 1000) return ledgerMemo.promise;
    const promise = gather();
    ledgerMemo = { at: Date.now(), promise };
    promise.catch(() => (ledgerMemo = null));
    return promise;
  }
  async function gather() {
    const [invoices, links, refunds] = await Promise.all([listOf("inv_"), listOf("lnk_"), listOf("rfd_")]);
    const refundedBy = new Map(); // payment id -> what has been sent back
    for (const f of refunds) if (f.status === "refunded") refundedBy.set(f.paymentId, (refundedBy.get(f.paymentId) || 0n) + units(f.amount));
    const byRef = new Map(invoices.map((inv) => [ethers.id(inv.id), inv]));
    const byLinkRef = new Map();
    for (const l of links) for (const r of linkRefs(l.id)) byLinkRef.set(r, l);
    const chain = await scanPaid();
    const now = Date.now();
    const rows = [];
    const onChain = new Set();
    for (const e of chain) {
      let inv = byRef.get(e.ref) || null;
      if (inv && onChain.has(inv.id)) inv = null; // a second payment carrying the same reference is not this invoice's
      // nor is one for another amount, or with a fee above this shop's (the store's own record of the transaction aside)
      if (inv && !same(inv.txHash, e.txHash) && (e.amount !== units(inv.amount) || e.fee > feeRaw)) inv = null;
      const link = inv ? null : byLinkRef.get(e.ref) || null;
      if (inv) onChain.add(inv.id);
      rows.push({
        id: inv ? inv.id : `${e.txHash}-${e.logIndex}`, status: "paid", source: inv ? "invoice" : link ? "link" : "other",
        amount: e.amount, fee: e.fee, payer: e.payer, payee: e.payee, orderId: inv ? inv.orderId ?? null : null, memo: (inv || link || {}).memo || "", metadata: inv ? inv.metadata || null : null, refunded: 0n,
        invoiceId: inv ? inv.id : null, link: link ? linkInfo(link) : null,
        createdAt: inv ? inv.createdAt : null, reservedAt: inv ? inv.reservedAt || null : null, paidAt: e.at, expiresAt: inv ? inv.expiresAt : null,
        txHash: e.txHash, blockNumber: e.blockNumber, logIndex: e.logIndex, ref: e.ref,
      });
    }
    for (const inv of invoices) if (!onChain.has(inv.id)) rows.push(invoiceRow(inv, now)); // paid without the splitter, signed ahead, open or past its time
    rows.sort((a, b) => whenOf(b) - whenOf(a) || (b.blockNumber ?? 0) - (a.blockNumber ?? 0) || (b.logIndex ?? 0) - (a.logIndex ?? 0));
    for (const r of rows) r.refunded = refundedBy.get(r.id) || 0n;
    return { rows, refunds, links: links.sort((a, b) => b.createdAt - a.createdAt).map((l) => Object.assign({}, l, { amount: units(l.amount), url: linkUrl(l) })) };
  }

  /** A payment link: anyone who opens it pays this shop with the passkey wallet. No invoice and no server call at payment time. */
  async function createLink(input) {
    if (!o.walletUrl) throw new CheckoutError("no_wallet", "Set walletUrl to make payment links");
    let raw;
    try {
      raw = ethers.parseUnits(String(input && input.amount), o.decimals);
    } catch (e) {
      throw new CheckoutError("bad_amount", "Malformed amount");
    }
    if (raw <= 0n) throw new CheckoutError("bad_amount", "The amount must be positive");
    const fresh = receiving ? await receiving.take() : null;
    const link = { id: "lnk_" + crypto.randomBytes(12).toString("hex"), amount: human(raw), memo: String((input && input.memo) || "").slice(0, 120), createdAt: Date.now(), payee: fresh ? fresh.address : o.payee, payeeIndex: fresh ? fresh.index : null };
    await store.set(link.id, link);
    return Object.assign({}, link, { url: linkUrl(link) });
  }

  // ───────── Webhooks ─────────
  // Events are kept in the store until every endpoint has answered (server/events.cjs), and GET /v1/events reads
  // them back. They are on when the shop has webhooks or an API to read them with.
  const eventsOn = !!((endpoints && endpoints.length) || o.apiKey || o.readKey || o.access);
  const hooks = eventsOn ? createEventLog({ store: store0, endpoints: endpoints || [], retryMs: o.webhookRetryMs, guard: o.webhookGuard, keepDays: o.eventKeepDays }) : null;
  const emit = (event) => hooks.emit(event).catch((e) => console.error("[checkout] event", event.id, e.message));
  const paymentEvent = (type, r) => ({ object: "event", id: S.eventId(type, r.id), type, createdAt: new Date().toISOString(), data: S.presentPayment(r, shopView) });
  // payments on chain in blocks after hookBlock have not been sent yet. It is kept in the store, so a restart sends
  // what was paid while the server was down; a first start sends nothing from before it.
  const HOOK_STATE = "whk_state";
  let hookBlock = null;
  let hookInit = null;
  const initHooks = () => {
    if (!hookInit) {
      hookInit = (async () => {
        const saved = await store0.get(HOOK_STATE);
        if (saved && Number.isInteger(saved.block)) return void (hookBlock = saved.block);
        hookBlock = await provider.getBlockNumber();
        await store0.set(HOOK_STATE, { id: HOOK_STATE, block: hookBlock });
      })().catch((e) => {
        hookInit = null;
        throw e;
      });
    }
    return hookInit;
  };
  if (hooks && o.splitter) initHooks().catch((e) => console.error("[checkout] webhooks:", e.message));
  let pumping = null;
  let pumpAgain = false;
  function pumpWebhooks() {
    if (!hooks || !o.splitter) return Promise.resolve();
    if (pumping) {
      pumpAgain = true;
      return pumping;
    }
    pumping = (async () => {
      await initHooks();
      do {
        pumpAgain = false;
        const { rows } = await gather();
        const fresh = rows.filter((r) => r.blockNumber != null && r.blockNumber > hookBlock).sort((a, b) => a.blockNumber - b.blockNumber || a.logIndex - b.logIndex);
        if (!fresh.length) continue;
        await Promise.all(fresh.map((r) => emit(paymentEvent("payment.paid", r))));
        hookBlock = fresh[fresh.length - 1].blockNumber; // a scanned block is read whole, so nothing later in it is left behind
        await store0.set(HOOK_STATE, { id: HOOK_STATE, block: hookBlock });
      } while (pumpAgain);
    })()
      .catch((e) => console.error("[checkout] webhooks:", e.message))
      .finally(() => {
        pumping = null;
      });
    return pumping;
  }

  /** What the shop holds now: its one wallet, or the sum of its receiving addresses (cached for half a minute). */
  let balanceMemo = null;
  async function shopBalance() {
    if (!receiving && !formerReceiving.length) return tokenRead.balanceOf(o.payee);
    if (balanceMemo && Date.now() - balanceMemo.at < 30000) return balanceMemo.value;
    const addrs = [...new Set([...fixedPayees, ...(await receivingAddresses("used"))])];
    let total = 0n;
    for (let i = 0; i < addrs.length; i += 50) for (const b of await Promise.all(addrs.slice(i, i + 50).map((a) => tokenRead.balanceOf(a)))) total += b;
    balanceMemo = { at: Date.now(), value: total };
    return total;
  }

  // ───────── Refunds ─────────
  // A refund is the shop's own transfer back to the payer. The server holds no key that can move the shop's money, so
  // it only prepares the transfer (to the payer the chain recorded, for at most what was paid), and the shop's wallet
  // signs it. Two ways to send it: the signed EIP-3009 transfer is handed here and the gas wallet submits it
  // (submitRefund), or the shop sends any transfer itself and reports the transaction (confirmRefund).
  const REFUND_MS = 7 * 86400000;
  const refundNow = (f, now = Date.now()) => (f.status === "open" && now > f.expiresAt ? "expired" : f.status);
  const refundTyped = (f) => ({
    domain: tokenDomain, types: { TransferWithAuthorization: AUTH_FIELDS }, primaryType: "TransferWithAuthorization",
    message: { from: f.from, to: f.to, value: units(f.amount).toString(), validAfter: "0", validBefore: String(f.validBefore), nonce: f.nonce },
  });
  const refundView = (f) => S.presentRefund(Object.assign({}, f, { status: refundNow(f), sign: refundNow(f) === "open" ? refundTyped(f) : null }), shopView);
  const loadRefund = async (id) => {
    const f = typeof id === "string" && /^rfd_[0-9a-f]{32}$/.test(id) ? await store.get(id) : null;
    if (!f) throw new CheckoutError("not_found", "No such refund", 404);
    return f;
  };
  let refundLock = Promise.resolve(); // one refund is made at a time, so two requests cannot both take the last of a payment
  const refundBusy = new Set();
  /** input: { payment (a payment id), amount? (default: all that is left), reason?, from? (default: the address the payment was paid to) } */
  function createRefund(input) {
    const run = refundLock.then(async () => {
      const i = input || {};
      if (!store0.list) throw new CheckoutError("not_supported", "Refunds need a store with list()", 501);
      const { rows, refunds } = await gather();
      const p = rows.find((x) => x.id === String(i.payment));
      if (!p) throw new CheckoutError("not_found", "No such payment", 404);
      if (p.status !== "paid" || !p.payer) throw new CheckoutError("not_paid", "Only a paid payment can be refunded", 409);
      const now = Date.now();
      let held = 0n; // already sent back, or prepared and still signable
      for (const f of refunds) if (f.paymentId === p.id && ["refunded", "open"].includes(refundNow(f, now))) held += units(f.amount);
      const left = p.amount - held;
      let raw;
      try {
        raw = i.amount == null ? left : ethers.parseUnits(String(i.amount), o.decimals);
      } catch (e) {
        throw new CheckoutError("bad_amount", "Malformed amount");
      }
      if (raw <= 0n || raw > left) throw new CheckoutError("bad_amount", left > 0n ? `The amount must be positive and at most ${human(left)} (what is left of this payment)` : "This payment is already refunded in full, or refunds for the rest are waiting to be signed");
      const from = i.from == null ? p.payee : String(i.from);
      if (!ethers.isAddress(from)) throw new CheckoutError("bad_request", "from must be an address (the wallet that sends the refund)");
      if (same(from, p.payer)) throw new CheckoutError("bad_request", "from is the payer");
      const id = "rfd_" + crypto.randomBytes(16).toString("hex");
      const f = {
        id, kind: "refund", status: "open", paymentId: p.id, invoiceId: p.invoiceId || null, orderId: p.orderId ?? null,
        amount: human(raw), reason: i.reason == null ? "" : String(i.reason).slice(0, 200), from: ethers.getAddress(from), to: ethers.getAddress(p.payer),
        // the signature runs out by the chain's clock (the token checks it there); expiresAt is the same moment on this server's clock
        nonce: ethers.id(id), createdAt: now, expiresAt: now + REFUND_MS, validBefore: (await chainNow()) + REFUND_MS / 1000, txHash: null, refundedAt: null,
      };
      await store.set(id, f);
      return refundView(f);
    });
    refundLock = run.catch(() => {});
    return run;
  }
  async function markRefunded(f, txHash) {
    Object.assign(f, { status: "refunded", txHash, refundedAt: Date.now() });
    await store.set(f.id, f);
    counters.refunds++;
    if (hooks) {
      const row = (await gather()).rows.find((x) => x.id === f.paymentId);
      if (row) emit({ object: "event", id: S.eventId("payment.refunded", f.id), type: "payment.refunded", createdAt: new Date().toISOString(), data: Object.assign(S.presentPayment(row, shopView), { refund: refundView(f) }) });
    }
    return refundView(f);
  }
  /** The token's Transfer of exactly this refund in a mined transaction. */
  async function refundTransfer(f, txHash, fromAny) {
    const receipt = await provider.getTransactionReceipt(txHash);
    if (!receipt) return { ok: false, reason: "not_found" };
    if (receipt.status !== 1) return { ok: false, reason: "failed" };
    const topic = iface.getEvent("Transfer").topicHash;
    const want = units(f.amount);
    const hit = receipt.logs.some((l) => same(l.address, o.token) && l.topics[0] === topic && (fromAny || same(ethers.dataSlice(l.topics[1], 12), f.from)) && same(ethers.dataSlice(l.topics[2], 12), f.to) && BigInt(l.data) === want);
    if (!hit) return { ok: false, reason: "no_transfer_event" };
    if (confirmations > 1 && (await provider.getBlockNumber()) - receipt.blockNumber + 1 < confirmations) return { ok: false, reason: "confirmations", pending: true };
    return { ok: true, blockNumber: receipt.blockNumber };
  }
  /** A refund this server sent: refunded (its view), still on its way (null), or failed (throws, and forgets it). */
  async function finishRefund(f, txHash, tries) {
    const r = await untilMined(() => refundTransfer(f, txHash, false), tries);
    if (r.ok) {
      await store0.set("rtx_" + txHash.toLowerCase(), { id: "rtx_" + txHash.toLowerCase(), refundId: f.id });
      return await markRefunded(f, txHash);
    }
    if (r.pending) return null;
    f.sentTx = null;
    await store.set(f.id, f);
    throw new CheckoutError("not_refunded", "The transaction did not carry the refund: " + r.reason, 502);
  }
  /** The shop's wallet signed the refund (refund.sign, EIP-712); the gas wallet sends it. body: { signature } or { sig: { v, r, s } } */
  async function submitRefund(id, body) {
    if (!tokenWrite) throw new CheckoutError("no_gas_wallet", "This server has no gas wallet; send the refund from your wallet and confirm it");
    const f = await loadRefund(id);
    if (f.status === "refunded") return refundView(f);
    if (refundNow(f) !== "open") throw new CheckoutError("not_open", "The refund is " + refundNow(f), 409);
    if (BigInt(await chainNow()) + 60n >= BigInt(f.validBefore)) throw new CheckoutError("expired", "The refund has expired; make a new one", 409);
    let sig;
    try {
      sig = ethers.Signature.from((body && body.signature) || (body && body.sig) || "");
    } catch (e) {
      throw new CheckoutError("rejected", "Malformed signature");
    }
    const typed = refundTyped(f);
    let signer = null;
    try {
      signer = ethers.verifyTypedData(typed.domain, typed.types, typed.message, sig);
    } catch (e) { /* not a signature */ }
    if (!same(signer, f.from)) throw new CheckoutError("rejected", "The signature is not from the refund's from address");
    if (refundBusy.has(f.id)) throw new CheckoutError("in_progress", "This refund is already being sent", 409);
    refundBusy.add(f.id);
    try {
      if (f.sentTx) {
        const done = await finishRefund(f, f.sentTx);
        if (done) return done;
        throw new CheckoutError("pending", "The refund was sent and is waiting for the chain: " + f.sentTx, 409);
      }
      const m = typed.message;
      const args = [m.from, m.to, m.value, 0, m.validBefore, m.nonce, sig.v, sig.r, sig.s];
      try {
        await tokenWrite.transferWithAuthorization.staticCall(...args);
      } catch (e) {
        throw new CheckoutError("rejected", "The token refused the refund (the from address may not hold enough; give another from, or send it yourself and confirm)");
      }
      const run = queue.then(async () => (await tokenWrite.transferWithAuthorization(...args)).hash);
      queue = run.catch(() => {});
      const txHash = await run;
      f.sentTx = txHash;
      await store.set(f.id, f);
      const done = await finishRefund(f, txHash);
      if (done) return done;
      throw new CheckoutError("pending", "The refund was sent and is waiting for the chain: " + txHash, 409);
    } finally {
      refundBusy.delete(f.id);
    }
  }
  /** The shop sent the refund from a wallet of its own and reports the transaction. body: { txHash }. A transaction counts for one refund only. */
  async function confirmRefund(id, body) {
    const f = await loadRefund(id);
    if (f.status === "refunded") return refundView(f);
    if (f.status === "cancelled") throw new CheckoutError("not_open", "The refund was cancelled", 409);
    const txHash = String((body && body.txHash) || "");
    if (!/^0x[0-9a-fA-F]{64}$/.test(txHash)) throw new CheckoutError("bad_tx", "Malformed transaction hash");
    const key = "rtx_" + txHash.toLowerCase();
    const used = await store0.get(key);
    if (used && used.refundId !== f.id) throw new CheckoutError("tx_used", "This transaction already counts for another refund", 409);
    const r = await refundTransfer(f, txHash, true);
    if (!r.ok) throw new CheckoutError(r.pending ? "pending" : "not_refunded", r.pending ? "Waiting for confirmations" : "The transaction does not carry this refund: " + r.reason, r.pending ? 409 : 400);
    if ((await blockTime(r.blockNumber)) < f.createdAt - 600000) throw new CheckoutError("not_refunded", "The transaction is older than the refund");
    await store0.set(key, { id: key, refundId: f.id });
    return markRefunded(f, txHash);
  }
  async function cancelRefund(id) {
    const f = await loadRefund(id);
    if (f.status === "refunded") throw new CheckoutError("not_open", "The refund was already sent", 409);
    if (f.status !== "cancelled") {
      // a signature already made stays valid at the token until validBefore; the shop's wallet can void it there (cancelAuthorization)
      Object.assign(f, { status: "cancelled", cancelledAt: Date.now() });
      await store.set(f.id, f);
    }
    return refundView(f);
  }

  // ───────── Back to yen (JPYC EX redemption) ─────────
  // JPYC Inc. pays yen into the shop's bank account for JPYC at face value (1 JPYC = 1 yen) through JPYC EX, its own
  // service, under its licence. The shop books the redemption there and is shown an address, an exact quantity and a
  // deadline. JPYC EX redeems only a transfer of exactly that quantity, from the wallet registered there, before the
  // deadline; anything else is not redeemed. This part prepares that transfer so none of the three can be wrong. It
  // never sees the bank account, never holds yen and never touches JPYC EX: the shop's wallet signs, as for a refund.
  const REDEEM = o.redeem || null;
  const REDEEM_MAX_MS = 7 * 86400000;
  const redeemNow = (f, now = Date.now()) => (f.status === "open" && now > f.expiresAt ? "expired" : f.status);
  const redeemTyped = (f) => ({
    domain: tokenDomain, types: { TransferWithAuthorization: AUTH_FIELDS }, primaryType: "TransferWithAuthorization",
    message: { from: f.from, to: f.to, value: units(f.amount).toString(), validAfter: "0", validBefore: String(f.validBefore), nonce: f.nonce },
  });
  const redeemView = (f) => S.presentRedemption(Object.assign({}, f, { status: redeemNow(f), sign: redeemNow(f) === "open" ? redeemTyped(f) : null }), shopView);
  const needRedeem = () => {
    if (!REDEEM) throw new CheckoutError("not_supported", "Redemption is off: give redeem: { wallet } (the wallet registered at JPYC EX)", 501);
  };
  const loadRedemption = async (id) => {
    needRedeem();
    const f = typeof id === "string" && /^rdm_[0-9a-f]{32}$/.test(id) ? await store.get(id) : null;
    if (!f) throw new CheckoutError("not_found", "No such redemption", 404);
    return f;
  };
  let redeemLock = Promise.resolve();
  const redeemBusy = new Set();
  /** What the registered wallet holds, what waits in the shop's other addresses (move it there first), what is booked. */
  async function redeemable() {
    needRedeem();
    const [held, total, list] = await Promise.all([tokenRead.balanceOf(REDEEM.wallet), shopBalance(), listOf("rdm_")]);
    const walletIsPayee = [...fixedPayees, ...(receiving ? await receivingAddresses("used") : [])].some((a) => same(a, REDEEM.wallet));
    const elsewhere = walletIsPayee ? total - held : total;
    let booked = 0n;
    const now = Date.now();
    for (const f of list) if (redeemNow(f, now) === "open") booked += units(f.amount);
    const notifyAt = units(REDEEM.notifyAt);
    const free = held > booked ? held - booked : 0n;
    // JPYC EX takes whole yen: the part of a yen left over stays in the wallet
    const whole = free - (free % 10n ** BigInt(o.decimals));
    return {
      object: "redeemable", wallet: REDEEM.wallet, balance: human(held), booked: human(booked), available: human(whole),
      elsewhere: human(elsewhere > 0n ? elsewhere : 0n), notifyAt: human(notifyAt), ready: whole >= notifyAt && whole > 0n,
      service: "https://ex.jpyc.co.jp/",
    };
  }
  /**
   * input: { to (the address JPYC EX shows after the booking), amount (the booked quantity, whole yen), deadline (ISO time
   * or ms: the booking's deadline), reference? (the booking's number, so it is not booked twice) }
   */
  function createRedemption(input) {
    const run = redeemLock.then(async () => {
      needRedeem();
      const i = input || {};
      if (!store0.list) throw new CheckoutError("not_supported", "Redemption needs a store with list()", 501);
      const to = String(i.to || "");
      if (!ethers.isAddress(to) || /^0x0{40}$/i.test(to)) throw new CheckoutError("bad_request", "to must be the address JPYC EX shows for this booking");
      if (same(to, REDEEM.wallet) || (await ownsAddress(to))) throw new CheckoutError("bad_request", "to is one of the shop's own addresses; it must be the address JPYC EX shows");
      if (REDEEM.to && !REDEEM.to.some((a) => same(a, to))) throw new CheckoutError("bad_request", "to is not one of the JPYC EX addresses this shop allows (redeem.to)");
      const amount = String(i.amount == null ? "" : i.amount).replace(/,/g, "").trim();
      if (!/^[1-9][0-9]{0,8}$/.test(amount)) throw new CheckoutError("bad_amount", "amount must be the booked quantity in whole yen (JPYC EX redeems only that exact quantity)");
      const deadline = typeof i.deadline === "number" ? i.deadline : Date.parse(String(i.deadline || ""));
      const now = Date.now();
      if (!Number.isFinite(deadline)) throw new CheckoutError("bad_request", "deadline must be the booking's deadline (an ISO time)");
      if (deadline < now + 300000) throw new CheckoutError("bad_request", "The booking's deadline is less than 5 minutes away or past; book again at JPYC EX");
      const reference = i.reference == null ? "" : String(i.reference).slice(0, 60);
      const list = await listOf("rdm_");
      for (const f of list) {
        const st = redeemNow(f, now);
        if (reference && f.reference === reference && st !== "cancelled" && st !== "expired") throw new CheckoutError("duplicate", "This booking already has a transfer (" + f.id + ")", 409);
        if (st === "open" && same(f.to, to) && f.amount === amount && f.deadline === deadline) throw new CheckoutError("duplicate", "The same booking is already prepared (" + f.id + ")", 409);
      }
      const r = await redeemable();
      if (units(amount) > units(r.available)) {
        throw new CheckoutError("short", `The registered wallet can send ${r.available} for redemption now` + (units(r.elsewhere) > 0n ? ` (${r.elsewhere} waits in the shop's other addresses: move it to the registered wallet first, scripts/sweep.cjs)` : "") + "; book that or less", 409);
      }
      const id = "rdm_" + crypto.randomBytes(16).toString("hex");
      const expiresAt = Math.min(deadline, now + REDEEM_MAX_MS);
      const chainAt = await chainNow();
      const f = {
        id, kind: "redemption", status: "open", from: ethers.getAddress(REDEEM.wallet), to: ethers.getAddress(to), amount, deadline, reference,
        // the signature runs out at the booking's deadline by the chain's clock: a late transfer cannot be sent at all
        nonce: ethers.id(id), createdAt: now, expiresAt, validBefore: chainAt + Math.floor((expiresAt - now) / 1000), txHash: null, sentAt: null,
        // the deadline on the chain's clock, to judge when a transfer was mined (the two clocks agree on a live chain)
        chainDeadline: chainAt + Math.floor((deadline - now) / 1000),
      };
      await store.set(id, f);
      return redeemView(f);
    });
    redeemLock = run.catch(() => {});
    return run;
  }
  /** The registered wallet's Transfer of exactly this quantity to this address, mined before the deadline. */
  async function redeemTransfer(f, txHash) {
    const receipt = await provider.getTransactionReceipt(txHash);
    if (!receipt) return { ok: false, reason: "not_found" };
    if (receipt.status !== 1) return { ok: false, reason: "failed" };
    const topic = iface.getEvent("Transfer").topicHash;
    const want = units(f.amount);
    // JPYC EX redeems a transfer from the registered wallet only, so the sender is checked whichever way it was sent
    const hit = receipt.logs.some((l) => same(l.address, o.token) && l.topics[0] === topic && same(ethers.dataSlice(l.topics[1], 12), f.from) && same(ethers.dataSlice(l.topics[2], 12), f.to) && BigInt(l.data) === want);
    if (!hit) return { ok: false, reason: "no_transfer_event" };
    if (confirmations > 1 && (await provider.getBlockNumber()) - receipt.blockNumber + 1 < confirmations) return { ok: false, reason: "confirmations", pending: true };
    return { ok: true, blockNumber: receipt.blockNumber };
  }
  async function markRedeemSent(f, txHash) {
    Object.assign(f, { status: "sent", txHash, sentAt: Date.now() });
    await store.set(f.id, f);
    counters.redemptions++;
    const view = redeemView(f);
    if (hooks) emit({ object: "event", id: S.eventId("redemption.sent", f.id), type: "redemption.sent", createdAt: new Date().toISOString(), data: view });
    return view;
  }
  /** The registered wallet signed (redemption.sign, EIP-712); the gas wallet sends it. body: { signature } or { sig: { v, r, s } } */
  /** A transfer to JPYC EX this server sent: sent (its view), still on its way (null), or failed (throws, and forgets it). */
  async function finishRedeem(f, txHash, tries) {
    const r = await untilMined(() => redeemTransfer(f, txHash), tries);
    if (r.ok) {
      await store0.set("dtx_" + txHash.toLowerCase(), { id: "dtx_" + txHash.toLowerCase(), redemptionId: f.id });
      return await markRedeemSent(f, txHash);
    }
    if (r.pending) return null;
    f.sentTx = null;
    await store.set(f.id, f);
    throw new CheckoutError("not_sent", "The transaction did not carry the transfer: " + r.reason, 502);
  }
  async function submitRedemption(id, body) {
    const f = await loadRedemption(id);
    if (f.status === "sent") return redeemView(f);
    if (!tokenWrite) throw new CheckoutError("no_gas_wallet", "This server has no gas wallet; send the transfer from the registered wallet and confirm it");
    if (redeemNow(f) !== "open") throw new CheckoutError("not_open", "The redemption is " + redeemNow(f), 409);
    if (BigInt(await chainNow()) + 60n >= BigInt(f.validBefore)) throw new CheckoutError("expired", "The booking's deadline has come; book again at JPYC EX", 409);
    let sig;
    try {
      sig = ethers.Signature.from((body && body.signature) || (body && body.sig) || "");
    } catch (e) {
      throw new CheckoutError("rejected", "Malformed signature");
    }
    const typed = redeemTyped(f);
    let signer = null;
    try {
      signer = ethers.verifyTypedData(typed.domain, typed.types, typed.message, sig);
    } catch (e) { /* not a signature */ }
    if (!same(signer, f.from)) throw new CheckoutError("rejected", "The signature is not from the wallet registered at JPYC EX");
    if (redeemBusy.has(f.id)) throw new CheckoutError("in_progress", "This redemption is already being sent", 409);
    redeemBusy.add(f.id);
    try {
      if (f.sentTx) {
        const done = await finishRedeem(f, f.sentTx);
        if (done) return done;
        throw new CheckoutError("pending", "The transfer was sent and is waiting for the chain: " + f.sentTx, 409);
      }
      const m = typed.message;
      const args = [m.from, m.to, m.value, 0, m.validBefore, m.nonce, sig.v, sig.r, sig.s];
      try {
        await tokenWrite.transferWithAuthorization.staticCall(...args);
      } catch (e) {
        throw new CheckoutError("rejected", "The token refused the transfer (the registered wallet may not hold enough)");
      }
      const run = queue.then(async () => (await tokenWrite.transferWithAuthorization(...args)).hash);
      queue = run.catch(() => {});
      const txHash = await run;
      f.sentTx = txHash;
      await store.set(f.id, f);
      const done = await finishRedeem(f, txHash);
      if (done) return done;
      throw new CheckoutError("pending", "The transfer was sent and is waiting for the chain: " + txHash, 409);
    } finally {
      redeemBusy.delete(f.id);
    }
  }
  /** The shop sent the transfer from the registered wallet itself and reports it. body: { txHash } */
  async function confirmRedemption(id, body) {
    const f = await loadRedemption(id);
    if (f.status === "sent") return redeemView(f);
    if (f.status === "cancelled") throw new CheckoutError("not_open", "The redemption was cancelled", 409);
    const txHash = String((body && body.txHash) || "");
    if (!/^0x[0-9a-fA-F]{64}$/.test(txHash)) throw new CheckoutError("bad_tx", "Malformed transaction hash");
    const key = "dtx_" + txHash.toLowerCase();
    const used = await store0.get(key);
    if (used && used.redemptionId !== f.id) throw new CheckoutError("tx_used", "This transaction already counts for another redemption", 409);
    const r = await redeemTransfer(f, txHash);
    if (!r.ok) throw new CheckoutError(r.pending ? "pending" : "not_sent", r.pending ? "Waiting for confirmations" : "The transaction is not this transfer (from the registered wallet, to the booked address, the booked quantity): " + r.reason, r.pending ? 409 : 400);
    const at = await blockTime(r.blockNumber);
    if (at < f.createdAt - 600000) throw new CheckoutError("not_sent", "The transaction is older than the redemption");
    if (at > (f.chainDeadline != null ? f.chainDeadline * 1000 : f.deadline)) throw new CheckoutError("late", "The transfer was mined after the booking's deadline; JPYC EX does not redeem it. Ask JPYC EX support", 409);
    await store0.set(key, { id: key, redemptionId: f.id });
    return markRedeemSent(f, txHash);
  }
  async function cancelRedemption(id) {
    const f = await loadRedemption(id);
    if (f.status === "sent") throw new CheckoutError("not_open", "The transfer was already sent", 409);
    if (f.status !== "cancelled") {
      // a signature already made stays valid at the token until the deadline; the wallet can void it there (cancelAuthorization)
      Object.assign(f, { status: "cancelled", cancelledAt: Date.now() });
      await store.set(f.id, f);
    }
    return redeemView(f);
  }

  /** An unpaid invoice is closed: the pay button shows it cancelled and this server sends nothing for it. */
  async function cancelInvoice(id) {
    const inv = await load(id);
    if (inv.status === "paid") throw new CheckoutError("already_paid", "The invoice is paid; refund it instead", 409);
    if (busy.has(inv.id)) throw new CheckoutError("in_progress", "A payment for this invoice is being sent", 409);
    if (inv.status !== "cancelled") {
      Object.assign(inv, { status: "cancelled", cancelledAt: Date.now(), reservation: null });
      reserved.delete(inv.id);
      await store.set(inv.id, inv);
    }
    return inv;
  }

  // ───────── Idempotency ─────────
  // A POST with the header Idempotency-Key is done once: a repeat with the same key and body gets the first answer
  // back (for a day), so a client that lost the answer can simply send again.
  const IDEM_MS = 86400000;
  const idemFlights = new Map();
  async function idempotent(req, res, access, path, body, run) {
    const key = req.headers && req.headers["idempotency-key"];
    if (key == null || key === "") return run();
    if (String(key).length > 255) throw new CheckoutError("bad_request", "Idempotency-Key must be 255 characters at most");
    const sha = (x) => crypto.createHash("sha256").update(x).digest("hex");
    const id = "idem_" + sha(access + "\n" + key).slice(0, 40);
    const hash = sha(path + "\n" + JSON.stringify(body));
    while (idemFlights.has(id)) await idemFlights.get(id).catch(() => {});
    const had = await store0.get(id);
    if (had && Date.now() - had.at < IDEM_MS) {
      if (had.hash !== hash) throw new CheckoutError("idempotency_mismatch", "This Idempotency-Key was used with another request", 409);
      res.setHeader("idempotent-replayed", "true");
      return had.body;
    }
    const flight = Promise.resolve().then(run);
    idemFlights.set(id, flight);
    try {
      const out = await flight;
      await store0.set(id, { id, kind: "idem", hash, body: out, at: Date.now() });
      return out;
    } finally {
      idemFlights.delete(id);
    }
  }

  // ───────── Receipts (server/receipt.cjs) ─────────
  const receiptShop = (refunded) => ({ issuer, symbol: o.symbol || "", decimals: Number(o.decimals), chainName: o.chainName || (Number(o.chainId) === 137 ? "Polygon" : null), explorer: o.explorer || null, refunded: human(refunded || 0n) });
  async function receipt(paymentId) {
    const row = (await ledger()).rows.find((x) => x.id === paymentId);
    if (!row) throw new CheckoutError("not_found", "No such payment", 404);
    const inv = row.invoiceId ? await store.get(row.invoiceId) : null;
    try {
      // a payment with no invoice (a payment link, another wallet) gets a plain receipt from what the chain shows
      return R.receiptOf(inv && row.status === "paid" ? Object.assign({}, inv, { status: "paid", paidAt: row.paidAt, payer: row.payer, txHash: row.txHash }) : { id: row.id, status: row.status, amount: human(row.amount), memo: row.memo, orderId: row.orderId, paidAt: row.paidAt, payer: row.payer, txHash: row.txHash, tax: null }, receiptShop(row.refunded));
    } catch (e) {
      throw new CheckoutError(e.code || "bad_request", e.message, e.status);
    }
  }

  // ───────── The API (docs/API.md) ─────────
  // The same answers over HTTP (<mount>/v1/*) and from Node (checkout.api.*).
  const api = {
    /**
     * The store against the chain, which is the record that counts. Finds: an invoice the store calls paid that the
     * chain does not show (a changed or broken store: hand nothing over for it); a payment on chain the store missed
     * (fixed here: the chain proves it); a second payment with the same invoice's reference (refund it).
     * Returns { checked, problems: [{ invoiceId, problem, txHash? }], fixed: [invoiceId] }.
     */
    async verify() {
      const items = await listOf("inv_");
      const problems = [];
      const fixed = [];
      const seen = new Map();
      if (split) {
        const byRef = new Map(items.map((inv) => [ethers.id(inv.id), inv]));
        for (const e of await scanPaid()) {
          const inv = byRef.get(e.ref);
          if (!inv) continue;
          // a transfer carrying this reference that is not this invoice's payment (another amount, a fee of the payer's own)
          if (!same(inv.txHash, e.txHash) && (e.amount !== units(inv.amount) || e.fee > feeRaw)) continue;
          if (seen.has(inv.id)) {
            problems.push({ invoiceId: inv.id, problem: "paid_twice", txHash: e.txHash });
            continue;
          }
          seen.set(inv.id, e);
          if (inv.status !== "paid") {
            const r = await checkTx(inv, e.txHash);
            if (r.ok) {
              await markPaid(inv, e.txHash, r.payer, r.feePaid);
              fixed.push(inv.id);
            }
          }
        }
      }
      // the scan covers recent blocks only (fromBlock, historyBlocks): anything paid it did not see is read from its own transaction
      for (const inv of items) {
        if (inv.status !== "paid" || seen.has(inv.id)) continue;
        const r = inv.txHash ? await checkTx(inv, inv.txHash).catch(() => ({ ok: false, reason: "bad_tx" })) : { ok: false, reason: "no_tx" };
        if (!r.ok && !r.pending) problems.push({ invoiceId: inv.id, problem: "paid_in_store_only", reason: r.reason, txHash: inv.txHash || null });
      }
      lastVerify = { at: new Date().toISOString(), checked: items.length, problems: problems.length, fixed: fixed.length };
      return { object: "verification", checked: items.length, problems, fixed };
    },
    async shop(access) {
      const [{ rows }, balance] = await Promise.all([ledger(), shopBalance()]);
      let waiting = 0n;
      let waitingCount = 0;
      for (const r of rows) {
        if (r.status !== "reserved") continue;
        waiting += r.amount;
        waitingCount++;
      }
      return {
        object: "shop", name: (typeof o.shopName === "function" ? o.shopName() : o.shopName) || "", payee: o.payee || null, receiving: receiving ? "per_order" : "one_address", addressesUsed: receiving ? (await receiving.used()).length : null, token: o.token, currency: o.symbol || "", decimals: Number(o.decimals), chainId: Number(o.chainId),
        test: TEST_CHAINS.has(Number(o.chainId)), fee: human(feeRaw), explorer: o.explorer || null, links: !!o.walletUrl, webhooks: hooks ? hooks.count : 0,
        balance: human(balance), waiting: { amount: human(waiting), count: waitingCount }, access: access || "full",
        redeem: REDEEM ? { wallet: REDEEM.wallet } : null, walletUrl: o.walletUrl || null,
      };
    },
    payments: async (q = {}) => S.listPayments((await ledger()).rows, q, shopView),
    paymentsCsv: async (q = {}) => S.paymentsCsv((await ledger()).rows, q, shopView),
    async payment(id) {
      const r = (await ledger()).rows.find((x) => x.id === id);
      if (!r) throw new CheckoutError("not_found", "No such payment", 404);
      return S.presentPayment(r, shopView);
    },
    summary: async (q = {}) => S.summary((await ledger()).rows, q, shopView),
    customers: async (q = {}) => S.customers((await ledger()).rows, q, shopView),
    async links() {
      const { rows, links } = await ledger();
      return { object: "list", data: links.map((l) => S.presentLink(l, rows, shopView)), hasMore: false, next: null, total: links.length };
    },
    async link(id) {
      const { rows, links } = await ledger();
      const l = links.find((x) => x.id === id);
      if (!l) throw new CheckoutError("not_found", "No such payment link", 404);
      return S.presentLink(l, rows, shopView);
    },
    async createLink(input) {
      const l = await createLink(input);
      return S.presentLink(Object.assign({}, l, { amount: units(l.amount) }), [], shopView);
    },
    /** For a shop whose own server is not Node: it asks this one for an invoice, then shows the pay button with its id. */
    async createInvoice(input) {
      const i = input || {};
      const minutes = i.expiresInMinutes == null ? undefined : Number(i.expiresInMinutes);
      if (minutes !== undefined && !(Number.isFinite(minutes) && minutes > 0 && minutes <= 43200)) throw new CheckoutError("bad_request", "expiresInMinutes must be from 1 to 43200 (30 days)");
      const inv = await createInvoice({ amount: i.amount, items: i.items, taxRate: i.taxRate, reduced: i.reduced, metadata: i.metadata, orderId: i.orderId == null ? null : String(i.orderId).slice(0, 200), memo: i.memo == null ? "" : String(i.memo), expiresInMinutes: minutes, customer: i.customer == null ? undefined : String(i.customer) });
      return S.presentPayment(invoiceRow(inv), shopView);
    },
    testWebhooks: async () => ({ object: "list", data: hooks ? await hooks.ping() : [] }),
    async cancelInvoice(id) {
      return S.presentPayment(invoiceRow(await cancelInvoice(id)), shopView);
    },
    createRefund, submitRefund, confirmRefund, cancelRefund,
    refund: async (id) => {
      const f = await loadRefund(id);
      // sent by this server, not yet read back: read it now (the dashboard asks again until it is done)
      if (f.status === "open" && f.sentTx && !refundBusy.has(f.id)) {
        try {
          const done = await finishRefund(f, f.sentTx, 1);
          if (done) return done;
        } catch (e) { /* failed on chain: open again */ }
      }
      return refundView(f);
    },
    refunds: async (q = {}) => S.listRefunds((await ledger()).refunds.map((f) => Object.assign({}, f, { status: refundNow(f), sign: null })), q, shopView),
    refundsCsv: async (q = {}) => S.refundsCsv((await ledger()).refunds.map((f) => Object.assign({}, f, { status: refundNow(f) })), q, shopView),
    redeemable, createRedemption, submitRedemption, confirmRedemption, cancelRedemption,
    redemption: async (id) => {
      const f = await loadRedemption(id);
      if (f.status === "open" && f.sentTx && !redeemBusy.has(f.id)) {
        try {
          const done = await finishRedeem(f, f.sentTx, 1);
          if (done) return done;
        } catch (e) { /* failed on chain: open again */ }
      }
      return redeemView(f);
    },
    async redemptions(q = {}) {
      needRedeem();
      return S.listRedemptions((await listOf("rdm_")).map((f) => Object.assign({}, f, { status: redeemNow(f), sign: null })), q, shopView);
    },
    receipt,
    receiptHtml: async (id, nonce) => R.receiptHtml(await receipt(id), nonce),
    events: async (q = {}) => (hooks ? hooks.list(q) : { object: "list", data: [], hasMore: false, next: null, total: 0 }),
    async event(id) {
      if (!hooks) throw new CheckoutError("not_found", "No such event", 404);
      return hooks.get(id);
    },
    async resendEvent(id) {
      if (!hooks) throw new CheckoutError("not_found", "No such event", 404);
      return hooks.resend(id);
    },
    /** Is this server able to take payments now: the node, the gas wallet, the store, what is owed to webhooks, the last check against the chain. */
    async health() {
      const out = { object: "health", ok: true, time: new Date().toISOString(), version: VERSION };
      const t0 = Date.now();
      try {
        const b = await provider.getBlock("latest");
        out.rpc = { ok: true, block: b.number, lagSeconds: Math.max(0, Math.floor(Date.now() / 1000) - b.timestamp), ms: Date.now() - t0 };
        if (Number(o.chainId) !== 31337 && out.rpc.lagSeconds > (o.maxLagSeconds ?? 300)) out.ok = false;
      } catch (e) {
        counters.rpcErrors++;
        out.rpc = { ok: false, error: String(e.shortMessage || e.message).slice(0, 200) };
        out.ok = false;
      }
      out.gas = null;
      if (o.gasWallet) {
        try {
          const address = await o.gasWallet.getAddress();
          const balance = await provider.getBalance(address);
          const low = o.gasFloor != null ? balance < ethers.parseEther(String(o.gasFloor)) : null;
          out.gas = { address, balance: ethers.formatEther(balance), floor: o.gasFloor != null ? String(o.gasFloor) : null, low };
          if (low) out.ok = false;
        } catch (e) {
          out.gas = { ok: false, error: String(e.shortMessage || e.message).slice(0, 200) };
          out.ok = false;
        }
      }
      try {
        await store0.get(HOOK_STATE);
        out.store = { ok: true };
      } catch (e) {
        out.store = { ok: false, error: String(e.message).slice(0, 200) };
        out.ok = false;
      }
      out.webhooks = { endpoints: hooks ? hooks.count : 0, pending: hooks ? await hooks.pending().catch(() => null) : 0 };
      out.verify = lastVerify;
      return out;
    },
    /** The same, as Prometheus text (GET /v1/metrics). */
    async metrics() {
      const h = await api.health();
      const lines = [];
      const m = (name, help, value, labels) => {
        if (value == null || Number.isNaN(Number(value))) return;
        if (!lines.some((l) => l.startsWith(`# HELP ${name} `))) lines.push(`# HELP ${name} ${help}`, `# TYPE ${name} ${name.endsWith("_total") ? "counter" : "gauge"}`);
        lines.push(`${name}${labels ? "{" + labels + "}" : ""} ${Number(value)}`);
      };
      m("yenrail_up", "1 when the server answers and every check passes", h.ok ? 1 : 0);
      m("yenrail_rpc_ok", "1 when the node answers", h.rpc.ok ? 1 : 0);
      m("yenrail_chain_block", "the newest block the node shows", h.rpc.block);
      m("yenrail_chain_lag_seconds", "age of the newest block", h.rpc.lagSeconds);
      if (h.gas && h.gas.balance != null) {
        m("yenrail_gas_balance", "the gas wallet's balance in the chain's coin", h.gas.balance);
        if (h.gas.low != null) m("yenrail_gas_low", "1 when the gas wallet is under its floor", h.gas.low ? 1 : 0);
      }
      m("yenrail_webhook_endpoints", "webhook endpoints configured", h.webhooks.endpoints);
      m("yenrail_webhooks_pending", "events with a delivery still owed", h.webhooks.pending);
      if (hooks) {
        m("yenrail_events_total", "events recorded since this process started", hooks.stats.emitted);
        m("yenrail_webhook_deliveries_total", "webhook tries since this process started", hooks.stats.delivered, 'result="ok"');
        m("yenrail_webhook_deliveries_total", "webhook tries since this process started", hooks.stats.failed, 'result="failed"');
        m("yenrail_webhook_gave_up_total", "deliveries abandoned after the last retry", hooks.stats.gaveUp);
      }
      m("yenrail_invoices_total", "invoices made since this process started", counters.invoices);
      m("yenrail_payments_total", "payments since this process started", counters.paid, 'result="paid"');
      m("yenrail_payments_total", "payments since this process started", counters.rejected, 'result="rejected"');
      m("yenrail_refunds_total", "refunds sent since this process started", counters.refunds);
      if (o.redeem) m("yenrail_redemptions_total", "transfers to JPYC EX sent or confirmed since this process started", counters.redemptions);
      m("yenrail_rpc_errors_total", "failed health reads of the node", counters.rpcErrors);
      if (lastVerify) {
        m("yenrail_verify_problems", "problems the last check of the store against the chain found", lastVerify.problems);
        m("yenrail_verify_last_timestamp_seconds", "when the store was last checked against the chain", Math.floor(Date.parse(lastVerify.at) / 1000));
      }
      return lines.join("\n") + "\n";
    },
  };

  const digest = (k) => crypto.createHash("sha256").update(k).digest();
  // a key, or several while you change it: [new, old], then drop the old one
  const keyList = (k) => (k == null ? [] : Array.isArray(k) ? k : [k]).filter(Boolean).map((x) => {
    if (typeof x !== "string" || x.length < 16) throw new CheckoutError("bad_config", "API keys must be strings of at least 16 characters");
    return digest(x);
  });
  const fullKeys = keyList(o.apiKey);
  const readKeys = keyList(o.readKey);
  // the register's key: it can make a payment link and see whether it was paid, nothing else (a tablet on a counter)
  const registerKeys = keyList(o.registerKey);
  const fullKey = fullKeys.length ? fullKeys[0] : null;
  const readKey = readKeys.length ? readKeys[0] : null;
  if (fullKeys.some((f) => readKeys.some((r) => f.equals(r)))) throw new CheckoutError("bad_config", "readKey must differ from apiKey");
  if (registerKeys.some((g) => fullKeys.concat(readKeys).some((k) => g.equals(k)))) throw new CheckoutError("bad_config", "registerKey must differ from apiKey and readKey");
  if (o.access != null && typeof o.access !== "function") throw new CheckoutError("bad_config", "access must be a function");
  const apiOn = !!(fullKey || readKey || o.access);
  /** "full", "read" or null for the request's Authorization: Bearer <key>. */
  const accessOf = (req) => {
    if (o.access) {
      const a = o.access(req);
      return a === "full" || a === "read" ? a : null;
    }
    const m = String((req.headers && req.headers.authorization) || "").match(/^Bearer (.+)$/);
    if (!m) return null;
    const d = digest(m[1]);
    let found = null;
    for (const k of fullKeys) if (crypto.timingSafeEqual(d, k)) found = found || "full";
    for (const k of readKeys) if (crypto.timingSafeEqual(d, k)) found = found || "read";
    for (const k of registerKeys) if (crypto.timingSafeEqual(d, k)) found = found || "register";
    if (found) return found;
    return null;
  };
  // read on every load (a few dozen KB, opened rarely), so an updated package needs no restart
  const dashboardPage = (nonce) => {
    const dir = path.join(__dirname, "..", "dashboard");
    const script = fs.readFileSync(path.join(dir, "app.js"), "utf8");
    return fs.readFileSync(path.join(dir, "index.html"), "utf8").replace("<!--app-->", () => `<script nonce="__NONCE__">\n${script}\n</script>`).split("__NONCE__").join(nonce);
  };

  // the register (register/): the shop types an amount and shows a QR code of a payment link
  const registerPage = (nonce) => {
    const dir = path.join(__dirname, "..", "register");
    const qr = fs.readFileSync(require.resolve("qrcode-generator"), "utf8");
    const script = fs.readFileSync(path.join(dir, "app.js"), "utf8");
    return fs.readFileSync(path.join(dir, "index.html"), "utf8").replace("<!--app-->", () => `<script nonce="__NONCE__">
${qr}
${script}
</script>`).split("__NONCE__").join(nonce);
  };

  const readJson = (req) =>
    new Promise((resolve, reject) => {
      if (req.body && typeof req.body === "object") return resolve(req.body); // already parsed (express.json())
      let raw = "";
      req.on("data", (c) => {
        raw += c;
        if (raw.length > 10000) reject(new CheckoutError("too_large", "Request too large", 413));
      });
      req.on("end", () => {
        try {
          resolve(raw ? JSON.parse(raw) : {});
        } catch (e) {
          reject(new CheckoutError("bad_json", "Malformed JSON"));
        }
      });
      req.on("error", reject);
    });

  /**
   * A Node HTTP handler. Mount it under a path (express: app.use("/pay", handler); plain http: strip the prefix first).
   *   GET  /invoice/:id   the invoice as the pay button needs it
   *   POST /submit        the signed transfer, sent by the gas wallet
   *   POST /confirm       a transaction the buyer sent from their wallet
   *   POST /reserve       a signature made ahead by a buyer who has no tokens yet
   * With apiKey (or readKey):
   *   /v1/*               the shop's API (Authorization: Bearer <key>; docs/API.md)
   *   GET  /dashboard     the shop's dashboard, a page that uses the API (it asks for the key)
   *   GET  /register      the register: type an amount, show a QR code, see it paid (the same key)
   */
  let ready = null;
  const pageNonce = (res) => {
    const nonce = crypto.randomBytes(16).toString("base64");
    res.setHeader("content-security-policy", `default-src 'none'; style-src 'nonce-${nonce}'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`);
    return nonce;
  };
  const sendPage = (res, html) => {
    res.statusCode = 200;
    res.setHeader("content-type", "text/html; charset=utf-8");
    res.setHeader("cache-control", "no-store");
    res.setHeader("x-content-type-options", "nosniff");
    res.setHeader("x-frame-options", "DENY");
    res.setHeader("referrer-policy", "no-referrer");
    res.end(html);
  };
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
      // the pay button on a shop's page calls these from another origin when this server runs apart from the shop
      const isPay = /^\/(invoice\/[^/]+|submit|confirm|reserve)$/.test(path);
      const origin = req.headers && req.headers.origin;
      if (isPay && origin && (payOrigins === "*" || payOrigins.has(origin))) {
        res.setHeader("access-control-allow-origin", payOrigins === "*" ? "*" : origin);
        res.setHeader("vary", "Origin");
        if (req.method === "OPTIONS") {
          res.setHeader("access-control-allow-methods", "GET, POST");
          res.setHeader("access-control-allow-headers", "content-type");
          res.setHeader("access-control-max-age", "600");
          res.statusCode = 204;
          return res.end();
        }
      }
      if (req.method === "GET" && path === "/healthz") return send(200, { ok: true }); // the process is up
      if (req.method === "GET" && path === "/readyz") {
        // able to take payments: the node answers (asked at most every 5 seconds). No details here; see GET /v1/health
        if (!ready || Date.now() - ready.at > 5000) ready = { at: Date.now(), ok: await provider.getBlockNumber().then(() => true, () => false) };
        return send(ready.ok ? 200 : 503, { ok: ready.ok });
      }
      const rc = path.match(/^\/invoice\/([^/]+)\/receipt$/);
      if (req.method === "GET" && rc) {
        // the receipt of a paid invoice, for the buyer: whoever holds the invoice id (128 random bits) may print it
        const inv = await load(decodeURIComponent(rc[1]));
        return sendPage(res, await api.receiptHtml(inv.id, pageNonce(res)));
      }
      const m = path.match(/^\/invoice\/([^/]+)$/);
      if (req.method === "GET" && m) return send(200, publicView(await settle(decodeURIComponent(m[1])))); // a reserved invoice is tried on every look
      if (req.method === "POST" && limiter.over(req, "pay")) throw new CheckoutError("too_many_requests", "Too many requests; try again in a minute", 429);
      if (req.method === "POST" && path === "/reserve") return send(200, publicView(await reserve(await readJson(req))));
      if (req.method === "POST" && path === "/submit") return send(200, publicView(await submit(await readJson(req))));
      if (req.method === "POST" && path === "/confirm") return send(200, publicView(await confirm(await readJson(req))));
      if (apiOn && (path === "/v1" || path.startsWith("/v1/"))) return await v1(req, res, path, send);
      const page = path === "/dashboard" || path === "/dashboard/" ? dashboardPage : path === "/register" || path === "/register/" ? registerPage : null;
      if (apiOn && o.dashboard !== false && req.method === "GET" && page) {
        const nonce = crypto.randomBytes(16).toString("base64");
        res.statusCode = 200;
        res.setHeader("content-type", "text/html; charset=utf-8");
        res.setHeader("cache-control", "no-store");
        res.setHeader("content-security-policy", `default-src 'none'; script-src 'nonce-${nonce}'; style-src 'nonce-${nonce}'; connect-src 'self'; img-src data:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`);
        res.setHeader("x-frame-options", "DENY");
        res.setHeader("referrer-policy", "no-referrer");
        return res.end(page(nonce));
      }
      if (next) return next();
      send(404, { error: { code: "not_found", message: "Not found" } });
    } catch (e) {
      const known = e instanceof CheckoutError || e instanceof S.ApiError;
      if (!known) console.error("[checkout]", e);
      send(known ? e.status : 500, { error: { code: known ? e.code : "server_error", message: known ? e.message : "Server error" } });
    }
  }

  async function v1(req, res, path, send) {
    const origin = req.headers && req.headers.origin;
    if (origin && origins.has(origin)) {
      res.setHeader("access-control-allow-origin", origin);
      res.setHeader("vary", "Origin");
    }
    if (req.method === "OPTIONS") {
      res.setHeader("access-control-allow-methods", "GET, POST");
      res.setHeader("access-control-allow-headers", "authorization, content-type");
      res.setHeader("access-control-max-age", "600");
      res.statusCode = 204;
      return res.end();
    }
    const access = accessOf(req);
    if (!access) throw new CheckoutError("unauthorized", "Wrong or missing key (Authorization: Bearer <apiKey>)", 401);
    const get = req.method === "GET";
    const post = req.method === "POST";
    if (access === "register") {
      const allowed = (get && (path === "/v1/links" || /^\/v1\/links\/[^/]+$/.test(path))) || (post && path === "/v1/links");
      if (!allowed) throw new CheckoutError("register_only", "This key can only make payment links and read them (the register)", 403);
    } else if (post && access !== "full") throw new CheckoutError("read_only", "This key can only read", 403);
    const q = Object.fromEntries(new URL(req.url || "/", "http://local").searchParams);
    if (get && path === "/v1/shop") return send(200, await api.shop(access));
    if (get && path === "/v1/verify") return send(200, await api.verify());
    if (get && path === "/v1/payments") {
      if (q.format !== "csv") return send(200, await api.payments(q));
      const csv = await api.paymentsCsv(q);
      res.statusCode = 200;
      res.setHeader("content-type", "text/csv; charset=utf-8");
      res.setHeader("content-disposition", 'attachment; filename="payments.csv"');
      res.setHeader("cache-control", "no-store");
      return res.end(csv);
    }
    const sendText = (type, text) => {
      res.statusCode = 200;
      res.setHeader("content-type", type);
      res.setHeader("cache-control", "no-store");
      res.end(text);
    };
    const rcp = path.match(/^\/v1\/payments\/([^/]+)\/receipt$/);
    if (get && rcp) {
      let id;
      try {
        id = decodeURIComponent(rcp[1]);
      } catch (e) {
        throw new CheckoutError("not_found", "No such payment", 404);
      }
      if (q.format === "html") return sendPage(res, await api.receiptHtml(id, pageNonce(res)));
      return send(200, await api.receipt(id));
    }
    const m = path.match(/^\/v1\/payments\/([^/]+)$/);
    if (get && m) {
      let id;
      try {
        id = decodeURIComponent(m[1]);
      } catch (e) {
        throw new CheckoutError("not_found", "No such payment", 404);
      }
      return send(200, await api.payment(id));
    }
    if (get && path === "/v1/summary") return send(200, await api.summary(q));
    if (get && path === "/v1/customers") return send(200, await api.customers(q));
    if (get && path === "/v1/links") return send(200, await api.links());
    if (get && path === "/v1/health") {
      const h = await api.health();
      return send(h.ok ? 200 : 503, h);
    }
    if (get && path === "/v1/metrics") return sendText("text/plain; version=0.0.4; charset=utf-8", await api.metrics());
    if (get && path === "/v1/events") return send(200, await api.events(q));
    if (get && path === "/v1/refunds") {
      if (q.format !== "csv") return send(200, await api.refunds(q));
      res.setHeader("content-disposition", 'attachment; filename="refunds.csv"');
      return sendText("text/csv; charset=utf-8", await api.refundsCsv(q));
    }
    const seg = (re) => {
      const x = path.match(re);
      if (!x) return null;
      try {
        return x.slice(1).map(decodeURIComponent);
      } catch (e) {
        throw new CheckoutError("not_found", "Not found", 404);
      }
    };
    let a;
    if (get && (a = seg(/^\/v1\/links\/([^/]+)$/))) return send(200, await api.link(a[0]));
    if (get && (a = seg(/^\/v1\/events\/([^/]+)$/))) return send(200, await api.event(a[0]));
    if (get && (a = seg(/^\/v1\/refunds\/([^/]+)$/))) return send(200, await api.refund(a[0]));
    if (get && path === "/v1/redeemable") return send(200, await api.redeemable());
    if (get && path === "/v1/redemptions") return send(200, await api.redemptions(q));
    if (get && (a = seg(/^\/v1\/redemptions\/([^/]+)$/))) return send(200, await api.redemption(a[0]));
    if (post) {
      const body = await readJson(req);
      const route = () => {
        if (path === "/v1/links") return api.createLink(body);
        if (path === "/v1/invoices") return api.createInvoice(body);
        if (path === "/v1/webhooks/test") return api.testWebhooks();
        if (path === "/v1/refunds") return api.createRefund(body);
        if ((a = seg(/^\/v1\/invoices\/([^/]+)\/cancel$/))) return api.cancelInvoice(a[0]);
        if ((a = seg(/^\/v1\/refunds\/([^/]+)\/submit$/))) return api.submitRefund(a[0], body);
        if ((a = seg(/^\/v1\/refunds\/([^/]+)\/confirm$/))) return api.confirmRefund(a[0], body);
        if ((a = seg(/^\/v1\/refunds\/([^/]+)\/cancel$/))) return api.cancelRefund(a[0]);
        if (path === "/v1/redemptions") return api.createRedemption(body);
        if ((a = seg(/^\/v1\/redemptions\/([^/]+)\/submit$/))) return api.submitRedemption(a[0], body);
        if ((a = seg(/^\/v1\/redemptions\/([^/]+)\/confirm$/))) return api.confirmRedemption(a[0], body);
        if ((a = seg(/^\/v1\/redemptions\/([^/]+)\/cancel$/))) return api.cancelRedemption(a[0]);
        if ((a = seg(/^\/v1\/events\/([^/]+)\/resend$/))) return api.resendEvent(a[0]);
        throw new CheckoutError("not_found", "No such API route (see docs/API.md)", 404);
      };
      return send(200, await idempotent(req, res, access, path, body, route));
    }
    throw new CheckoutError("not_found", "No such API route (see docs/API.md)", 404);
  }

  /** Is this one of the shop's receiving addresses (its wallet, or an address handed out from its xpub)? For a relay that serves only this shop. */
  const ownsAddress = async (a) => ethers.isAddress(a) && [...fixedPayees, ...(await receivingAddresses("known"))].some((x) => same(x, a));
  /** Resolves when the work in flight (a payment being sent, webhooks, the scheduled checks) is done. Call it before closing the store. */
  const idle = async () => {
    for (let i = 0; i < 3; i++) await Promise.allSettled([queue, pumping, keep.running, scanning, hookInit]);
  };
  return { idle, ownsAddress, createInvoice, cancelInvoice, submit, confirm, reserve, settle, settlePending, watch, tick, status, checkTx, handler, publicView, get: load, createLink, createRefund, submitRefund, confirmRefund, cancelRefund, createRedemption, submitRedemption, confirmRedemption, cancelRedemption, redeemable, receipt, api, events: hooks };
}

module.exports = { createCheckout, invoiceNonce, splitNonce, PROJECT_FEE, projectChain, CheckoutError, verifyWebhook: S.verifyWebhook };
