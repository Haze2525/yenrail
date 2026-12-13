// Paid downloads: after the payment the buyer gets the file. The file is served only for an invoice the server itself
// saw paid on chain, never because the browser says so; the link works for 24 hours after paying.
const shopCheckout = require("../shop.cjs");
const { json, body } = require("../one-time/server.cjs");

const FILES = [{ id: "sample-pack", title: "Voice sample pack (WAV, 30 lines)", price: "1500", name: "sample-pack.txt", content: "This stands in for the real file.\n" }];
const WINDOW_MS = 24 * 3600 * 1000;

module.exports = function download(chain, { note } = {}) {
  const checkout = shopCheckout(chain, { onPaid: (inv) => note && note(`download bought: ${inv.orderId}`) });
  return async function handler(req, res) {
    if (req.method === "GET" && req.url === "/files") return json(res, 200, FILES.map(({ content, ...f }) => f));
    if (req.method === "POST" && req.url === "/order") {
      const { file } = await body(req);
      const f = FILES.find((x) => x.id === file);
      if (!f) return json(res, 404, { error: { code: "no_file", message: "Unknown file" } });
      const inv = await checkout.createInvoice({ amount: f.price, orderId: f.id, memo: f.title });
      return json(res, 200, { invoice: inv.id });
    }
    const m = req.url.match(/^\/file\/(inv_[A-Za-z0-9]+)$/);
    if (req.method === "GET" && m) {
      let inv;
      try {
        inv = await checkout.get(m[1]);
      } catch (e) {
        return json(res, 404, { error: { code: "not_found", message: "No such purchase" } });
      }
      // the invoice id is the buyer's proof: it is long and random, and only they were shown it
      if (inv.status !== "paid") return json(res, 402, { error: { code: "not_paid", message: "Not paid yet" } });
      if (Date.now() - inv.paidAt > WINDOW_MS) return json(res, 410, { error: { code: "expired", message: "The download link has expired" } });
      const f = FILES.find((x) => x.id === inv.orderId);
      res.writeHead(200, { "content-type": "application/octet-stream", "content-disposition": `attachment; filename="${f.name}"`, "cache-control": "no-store" });
      return res.end(f.content);
    }
    return checkout.handler(req, res);
  };
};
