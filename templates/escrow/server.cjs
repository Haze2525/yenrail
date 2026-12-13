// Escrow for work made to order: the buyer's payment waits in the ServiceEscrow contract until the work is accepted
// (or the review period ends). Refunds, rejections and splits follow the terms both signed. Nobody else can move it.
//
// The flow, across two pages:
//   buyer  (index.html)   picks a work and connects a wallet: POST /order { work, payer }
//   seller (seller.html)  sees the order and agrees to the terms with one signature: POST /seller/offer
//                         (the server checks that the signature is the seller's, over the terms it set itself)
//   buyer                 sees the signed terms (GET /order/:id) and pays with one signature; POST /confirm reads the chain
//   both                  follow the deal on chain: deliver, accept, reject, refund, split
//
// The seller signs with their own wallet, so the seller's address is theirs (not derived from the shop's key).
// opts: { seller: the seller's wallet address (SELLER), sellerToken: the seller page's key (SELLER_TOKEN, 20+ characters),
//         store: where orders are kept (get/set/list, sync or async; memory when left out), onPaid(order) }
const crypto = require("node:crypto");
const { ethers } = require("ethers");
const Yenrail = require("../../sdk/yenrail.js");
const { json, body } = require("../one-time/server.cjs");

const WORKS = [
  { id: "narration", title: "30-second narration", amount: "10000", deliverInDays: 14, reviewDays: 7, revisionDays: 7, rejects: 2 },
  { id: "dialogue", title: "Game dialogue, 50 lines", amount: "30000", deliverInDays: 21, reviewDays: 7, revisionDays: 7, rejects: 2 },
];
const FEE_RATE = 0.005; // 0.5%: the platform's fee, out of what the seller receives
const OFFER_DAYS_MAX = 30; // a signed offer may be paid for at most this long
const TERMS_FIELDS = [
  { name: "payee", type: "address" }, { name: "amount", type: "uint256" }, { name: "feeRecipient", type: "address" }, { name: "fee", type: "uint256" },
  { name: "deliverWithin", type: "uint32" }, { name: "reviewPeriod", type: "uint32" }, { name: "revisionPeriod", type: "uint32" }, { name: "rejects", type: "uint8" }, { name: "ref", type: "bytes32" },
];
const OFFER_TYPES = { Offer: [{ name: "payer", type: "address" }, { name: "terms", type: "Terms" }, { name: "offerDeadline", type: "uint256" }], Terms: TERMS_FIELDS };

function memoryStore() {
  const m = new Map();
  return { get: (k) => m.get(k) || null, set: (k, v) => void m.set(k, v), list: (p) => [...m.entries()].filter(([k]) => k.startsWith(p)).map(([, v]) => v) };
}
const same = (a, b) => String(a || "").toLowerCase() === String(b || "").toLowerCase();
const isAddress = (a) => /^0x[0-9a-fA-F]{40}$/.test(a || "");
const fail = (res, status, code, message) => json(res, status, { error: { code, message } });

module.exports = function escrow(chain, o = {}) {
  const seller = o.seller || process.env.SELLER || null;
  const sellerToken = o.sellerToken || process.env.SELLER_TOKEN || null;
  const store = o.store || memoryStore();
  if (seller && !isAddress(seller)) throw new Error("SELLER must be the seller's wallet address");
  if (sellerToken && sellerToken.length < 20) throw new Error("SELLER_TOKEN must be at least 20 characters (a random string)");
  const provider = chain.rpcUrl || !chain.provider ? undefined : { request: ({ method, params }) => chain.provider.send(method, params || []) };
  const reader = Yenrail({ contract: chain.escrow, token: chain.token, chainId: chain.chainId, rpcUrl: chain.rpcUrl, provider, decimals: chain.decimals == null ? 18 : chain.decimals });
  // the chain's clock, not this machine's: the contract judges deadlines by it
  const now = o.now || (async () => Number((await (chain.provider || new ethers.JsonRpcProvider(chain.rpcUrl)).getBlock("latest")).timestamp));
  const key = (id) => "escrow_order_" + id;
  const load = async (id) => (/^ord_[0-9a-f]{32}$/.test(id || "") ? await store.get(key(id)) : null);
  const save = (order) => store.set(key(order.orderId), order);

  const view = (x) => x && ({
    orderId: x.orderId, title: x.title, payee: x.payee, payer: x.payer, amount: x.amount, fee: x.fee, feeRecipient: x.feeRecipient,
    deliverInDays: x.deliverInDays, reviewDays: x.reviewDays, revisionDays: x.revisionDays, rejects: x.rejects,
    offer: x.offer, paid: x.paid, dealId: x.dealId, created: x.created,
  });
  const sellerAllowed = (req) => {
    const h = String(req.headers.authorization || "");
    const given = Buffer.from(h.startsWith("Bearer ") ? h.slice(7) : "");
    const want = Buffer.from(sellerToken || "");
    return !!sellerToken && given.length === want.length && crypto.timingSafeEqual(given, want);
  };

  return async function handler(req, res) {
    const url = new URL(req.url, "http://localhost");
    if (req.method === "GET" && url.pathname === "/config") return json(res, 200, { chainId: Number(chain.chainId), token: chain.token, escrow: chain.escrow, tokenName: chain.tokenName || "JPY Coin", tokenVersion: chain.tokenVersion || "1", decimals: chain.decimals == null ? 18 : chain.decimals });
    if (req.method === "GET" && url.pathname === "/works") return json(res, 200, WORKS);
    if (req.method === "POST" && url.pathname === "/order") {
      // the server sets the terms: an amount or a seller from the browser is never trusted. In a marketplace the
      // seller is the work's seller's registered wallet, looked up here
      const { work, payer } = await body(req);
      const w = WORKS.find((x) => x.id === work);
      if (!seller) return fail(res, 503, "no_seller", "SELLER is not set");
      if (!w || !isAddress(payer)) return fail(res, 400, "bad_order", "Unknown work, or payer is not an address");
      if (same(payer, seller)) return fail(res, 400, "bad_order", "The seller cannot buy from themselves");
      const order = {
        orderId: "ord_" + crypto.randomBytes(16).toString("hex"), title: w.title, payee: ethers.getAddress(seller), payer: ethers.getAddress(payer),
        amount: w.amount, fee: String(Math.ceil(Number(w.amount) * FEE_RATE)), feeRecipient: chain.feeRecipient,
        deliverInDays: w.deliverInDays, reviewDays: w.reviewDays, revisionDays: w.revisionDays, rejects: w.rejects,
        offer: null, paid: false, dealId: null, created: Math.floor(Date.now() / 1000),
      };
      await save(order);
      return json(res, 200, view(order));
    }
    const one = url.pathname.match(/^\/order\/([a-z0-9_]+)$/);
    if (req.method === "GET" && one) {
      // the order id is a secret link: whoever has it sees the order (the buyer's page keeps it in its address)
      const order = await load(one[1]);
      return order ? json(res, 200, view(order)) : fail(res, 404, "not_found", "No such order");
    }
    if (url.pathname.startsWith("/seller/")) {
      if (!sellerToken) return fail(res, 503, "no_seller_token", "SELLER_TOKEN is not set");
      if (!sellerAllowed(req)) return fail(res, 401, "unauthorized", "Wrong seller key");
      if (req.method === "GET" && url.pathname === "/seller/orders") {
        const all = (await store.list("escrow_order_")).sort((a, b) => b.created - a.created).slice(0, 100);
        return json(res, 200, { seller, data: all.map(view) });
      }
      if (req.method === "POST" && url.pathname === "/seller/offer") {
        const { orderId, offerDeadline, offerSig } = await body(req);
        const order = await load(orderId);
        if (!order) return fail(res, 404, "not_found", "No such order");
        if (order.paid) return fail(res, 409, "paid", "Already paid");
        const deadline = Number(offerDeadline);
        const t0 = await now();
        if (!Number.isInteger(deadline) || deadline <= t0 || deadline > t0 + OFFER_DAYS_MAX * 86400) return fail(res, 400, "bad_deadline", `offerDeadline must be within ${OFFER_DAYS_MAX} days`);
        // the terms are rebuilt here from the order, so the signature only counts over exactly these
        const t = await reader.terms(order);
        const message = { payer: order.payer, terms: Object.assign({}, t, { amount: t.amount.toString(), fee: t.fee.toString() }), offerDeadline: deadline };
        let signer = null;
        try {
          signer = ethers.verifyTypedData({ name: "ServiceEscrow", version: "1", chainId: chain.chainId, verifyingContract: chain.escrow }, OFFER_TYPES, message, offerSig);
        } catch (e) {
          return fail(res, 400, "bad_signature", "Not a signature");
        }
        if (!same(signer, order.payee)) return fail(res, 400, "bad_signature", "Not signed by the seller's wallet, or over other terms");
        order.offer = { payer: order.payer, terms: message.terms, offerDeadline: deadline, offerSig };
        await save(order);
        return json(res, 200, view(order));
      }
      return fail(res, 404, "not_found", "Not found");
    }
    if (req.method === "POST" && url.pathname === "/confirm") {
      // never trust a deal id from the browser: read the chain
      const { orderId, dealId } = await body(req);
      const order = await load(orderId);
      if (!order) return json(res, 404, { ok: false, problems: ["unknown_order"] });
      const r = await reader.verify({ dealId, orderId, payee: order.payee, payer: order.payer, amount: order.amount, fee: order.fee, feeRecipient: order.feeRecipient });
      if (r.ok && !order.paid) {
        Object.assign(order, { paid: true, dealId: String(dealId) });
        await save(order);
        if (o.onPaid) o.onPaid(order);
      }
      return json(res, 200, { ok: r.ok, problems: r.problems, order: view(order) });
    }
    fail(res, 404, "not_found", "Not found");
  };
};
module.exports.WORKS = WORKS;
