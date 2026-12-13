// Invoices for work already agreed (B2B, commissions): the seller makes one with an amount and a due date, sends the
// link, and the client pays it from any wallet. The link holds only the invoice id.
const shopCheckout = require("../shop.cjs");
const { json, body } = require("../one-time/server.cjs");

module.exports = function invoice(chain, { note } = {}) {
  const checkout = shopCheckout(chain, { onPaid: (inv) => note && note(`invoice ${inv.orderId} paid ${inv.amount} JPYC`) });
  return async function handler(req, res) {
    // In your site only the signed-in seller may call this
    if (req.method === "POST" && req.url === "/invoices") {
      const { amount, item, reference, dueDays } = await body(req);
      const n = Number(amount);
      const days = Number(dueDays || 14);
      if (!Number.isInteger(n) || n < 1 || n > 10000000) return json(res, 400, { error: { code: "bad_amount", message: "A whole amount of JPYC" } });
      if (!Number.isInteger(days) || days < 1 || days > 30) return json(res, 400, { error: { code: "bad_due", message: "Due in 1 to 30 days" } });
      // keep names and emails out of these: they go into the store (docs/PRIVACY.md)
      const inv = await checkout.createInvoice({ amount: String(n), orderId: String(reference || "").slice(0, 60) || null, memo: String(item || "").slice(0, 120), expiresInMinutes: days * 1440 });
      return json(res, 200, { invoice: inv.id, dueAt: inv.expiresAt, url: `/invoice/#${inv.id}` });
    }
    return checkout.handler(req, res); // the client's page reads GET /invoice/:id and pays with POST /submit
  };
};
