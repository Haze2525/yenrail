// Top-up credits: the buyer buys a pack once and spends it inside your app (AI minutes, downloads, gifts).
// Paid packs are added on the server when the chain shows the payment; spending never touches the chain.
const shopCheckout = require("../shop.cjs");
const { json, body } = require("../one-time/server.cjs");

const PACKS = [
  { id: "small", credits: 100, price: "1000" },
  { id: "large", credits: 550, price: "5000" }, // 10% more
];

module.exports = function credits(chain, { note } = {}) {
  const balances = new Map(); // your database: user id -> credits
  const added = new Set(); // invoices already counted (a payment is reported more than once: watch, webhook, retries)
  const checkout = shopCheckout(chain, {
    onPaid: (inv) => {
      if (added.has(inv.id)) return;
      added.add(inv.id);
      const [user, pack] = String(inv.orderId).split(":");
      const p = PACKS.find((x) => x.id === pack);
      if (!p) return;
      balances.set(user, (balances.get(user) || 0) + p.credits);
      note && note(`+${p.credits} credits for ${user}`);
    },
  });
  // the demo's "signed-in user" is a header; in your site it is your session
  const userOf = (req) => String(req.headers["x-demo-user"] || "").replace(/[^a-z0-9_-]/gi, "").slice(0, 40) || null;
  return async function handler(req, res) {
    if (req.method === "GET" && req.url === "/packs") return json(res, 200, PACKS);
    if (req.method === "GET" && req.url === "/balance") {
      const u = userOf(req);
      return u ? json(res, 200, { credits: balances.get(u) || 0 }) : json(res, 401, { error: { code: "sign_in", message: "Sign in first" } });
    }
    if (req.method === "POST" && req.url === "/order") {
      const u = userOf(req);
      const { pack } = await body(req);
      const p = PACKS.find((x) => x.id === pack);
      if (!u || !p) return json(res, 400, { error: { code: "bad_order", message: "Sign in and pick a pack" } });
      // customer: every top-up by this user goes to one address of their own
      const inv = await checkout.createInvoice({ amount: p.price, orderId: `${u}:${p.id}`, memo: `${p.credits} credits`, customer: u });
      return json(res, 200, { invoice: inv.id });
    }
    if (req.method === "POST" && req.url === "/spend") {
      const u = userOf(req);
      const { credits: n } = await body(req);
      const have = balances.get(u) || 0;
      if (!u || !Number.isInteger(n) || n < 1) return json(res, 400, { error: { code: "bad_spend", message: "A whole number of credits" } });
      if (n > have) return json(res, 402, { error: { code: "not_enough", message: "Not enough credits" } });
      balances.set(u, have - n);
      return json(res, 200, { credits: have - n });
    }
    return checkout.handler(req, res);
  };
};
