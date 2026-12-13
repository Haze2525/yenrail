// One-time payments: the buyer signs once and pays the price. Each order is paid to an address of its own.
// Copy this file into your server and change the catalogue and onPaid. Nothing is held by anyone.
const { createCheckout } = require("../../server/checkout.cjs");

// Prices live on the server; the browser only names a product.
const PRODUCTS = [
  { id: "voice-pack", title: "Voice sample pack (30 lines)", price: "1200" },
  { id: "bgm", title: "Loopable BGM, 3 tracks", price: "800" },
];

/** chain: what templates/run.cjs passes (on Polygon: leave out token, tokenName, tokenVersion, decimals; give rpcUrl) */
module.exports = function oneTime(chain, { onPaid } = {}) {
  const checkout = createCheckout({
    payeeKey: chain.payeeKey, payee: chain.payee, // your xpub (scripts/receiving-key.cjs), or one fixed address
    token: chain.token, tokenName: chain.tokenName, tokenVersion: chain.tokenVersion, decimals: chain.decimals, chainId: chain.chainId, symbol: "JPYC",
    provider: chain.provider, gasWallet: chain.gasWallet,
    splitter: chain.splitter, fee: "1", feeRecipient: chain.feeRecipient,
    onPaid: (inv) => onPaid && onPaid(inv), // deliver the product here (it is also sent as a webhook if you give webhooks)
  });
  checkout.watch(3000);

  return async function handler(req, res) {
    if (req.method === "GET" && req.url === "/products") return json(res, 200, PRODUCTS);
    if (req.method === "POST" && req.url === "/order") {
      const { product } = await body(req);
      const p = PRODUCTS.find((x) => x.id === product);
      if (!p) return json(res, 404, { error: { code: "no_product", message: "Unknown product" } });
      // customer: your signed-in buyer's id gives each buyer one address of their own (leave it out: one per order)
      const inv = await checkout.createInvoice({ amount: p.price, orderId: p.id, memo: p.title, customer: undefined });
      return json(res, 200, { invoice: inv.id });
    }
    return checkout.handler(req, res); // GET /invoice/:id, POST /reserve, /submit, /confirm
  };
};

const json = (res, status, v) => {
  res.writeHead(status, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" });
  res.end(JSON.stringify(v));
};
const body = (req) => new Promise((resolve) => {
  let raw = "";
  req.on("data", (c) => {
    raw += c;
    if (raw.length > 10000) req.destroy(); // a request this large is not an order
  });
  req.on("end", () => {
    try {
      resolve(JSON.parse(raw || "{}"));
    } catch (e) {
      resolve({});
    }
  });
});
module.exports.json = json;
module.exports.body = body;
