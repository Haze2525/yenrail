// A cart: several products and quantities, one payment. The server prices the cart; the browser only names
// products and counts.
const shopCheckout = require("../shop.cjs");
const { json, body } = require("../one-time/server.cjs");

const CATALOGUE = [
  { id: "sticker", title: "Sticker set", price: "300" },
  { id: "acrylic", title: "Acrylic stand", price: "1800" },
  { id: "voice", title: "Signed voice message", price: "1000" },
];
const MAX_QTY = 20;

module.exports = function cart(chain, { note } = {}) {
  const orders = new Map(); // your database: order id -> lines
  const checkout = shopCheckout(chain, {
    onPaid: (inv) => {
      const o = orders.get(inv.orderId);
      if (o) o.paid = true; // ship here
      note && note(`cart ${inv.orderId} paid ${inv.amount} JPYC`);
    },
  });
  return async function handler(req, res) {
    if (req.method === "GET" && req.url === "/catalogue") return json(res, 200, CATALOGUE);
    if (req.method === "POST" && req.url === "/order") {
      const { lines } = await body(req);
      if (!Array.isArray(lines) || !lines.length || lines.length > CATALOGUE.length) return json(res, 400, { error: { code: "bad_cart", message: "Empty or malformed cart" } });
      let total = 0n;
      const priced = [];
      for (const l of lines) {
        const p = CATALOGUE.find((x) => x.id === (l && l.id));
        const qty = Number(l && l.qty);
        if (!p || !Number.isInteger(qty) || qty < 1 || qty > MAX_QTY || priced.some((x) => x.id === p.id)) return json(res, 400, { error: { code: "bad_cart", message: "Unknown product or bad quantity" } });
        total += BigInt(p.price) * BigInt(qty);
        priced.push({ id: p.id, title: p.title, qty, price: p.price });
      }
      const orderId = "cart_" + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
      orders.set(orderId, { lines: priced, total: String(total), paid: false });
      const inv = await checkout.createInvoice({ amount: String(total), orderId, memo: priced.map((x) => `${x.title} x${x.qty}`).join(", ").slice(0, 200) });
      return json(res, 200, { invoice: inv.id, total: String(total), lines: priced });
    }
    return checkout.handler(req, res);
  };
};
