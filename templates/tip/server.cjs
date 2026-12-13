// Pay what you want: tips, donations, "support the creator". The buyer picks the amount within your limits.
const shopCheckout = require("../shop.cjs");
const { json, body } = require("../one-time/server.cjs");

const MIN = 100;
const MAX = 100000;

module.exports = function tip(chain, { note } = {}) {
  const checkout = shopCheckout(chain, { onPaid: (inv) => note && note(`tip of ${inv.amount} JPYC`) });
  return async function handler(req, res) {
    if (req.method === "GET" && req.url === "/limits") return json(res, 200, { min: MIN, max: MAX, suggested: [300, 1000, 3000] });
    if (req.method === "POST" && req.url === "/order") {
      const { amount } = await body(req);
      const n = Number(amount);
      if (!Number.isInteger(n) || n < MIN || n > MAX) return json(res, 400, { error: { code: "bad_amount", message: `From ${MIN} to ${MAX} JPYC, whole numbers` } });
      // no message or name is kept: a tip is anonymous unless your site signs the buyer in
      const inv = await checkout.createInvoice({ amount: String(n), orderId: "tip", memo: "Tip" });
      return json(res, 200, { invoice: inv.id });
    }
    return checkout.handler(req, res);
  };
};
