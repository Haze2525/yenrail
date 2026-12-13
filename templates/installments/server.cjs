// Installments: one price paid in equal monthly parts, on the subscription contract. The buyer signs once; each part
// is collected in its own window. A missed part is not charged late: the template marks the order behind and you
// decide (pause the service, ask the buyer to pay the part directly). Nothing is lent: the buyer pays as they go.
const { createSubscriptions } = require("../../server/subscriptions.cjs");
const { json, body } = require("../one-time/server.cjs");

const ITEMS = [{ id: "course", title: "Voice acting course (12 lessons)", total: 36000, splits: [1, 3, 6, 12] }];

module.exports = function installments(chain, { note } = {}) {
  const orders = new Map(); // your database: subscription id -> { item, parts, paid, behind }
  const subs = createSubscriptions({
    contract: chain.subscriptions, payeeKey: chain.payeeKey, payee: chain.payee,
    token: chain.token, tokenName: chain.tokenName, tokenVersion: chain.tokenVersion, decimals: chain.decimals, chainId: chain.chainId, symbol: "JPYC",
    provider: chain.provider, gasWallet: chain.gasWallet, fee: "1", feeRecipient: chain.feeRecipient,
    onEvent: (type, s, x) => {
      const o = orders.get(s.id);
      if (o && type === "subscription.collected") o.paid += 1;
      if (o && type === "subscription.missed") o.behind = true;
      if (o && type === "subscription.completed") o.done = true;
      note && note(`${type}${x && x.period != null ? " (part " + (x.period + 1) + ")" : ""} ${s.id}`);
    },
  });
  subs.watch(3000);
  const handler = async function (req, res) {
    if (req.method === "GET" && req.url === "/items") return json(res, 200, ITEMS);
    if (req.method === "POST" && req.url === "/order") {
      const { item, parts } = await body(req);
      const it = ITEMS.find((x) => x.id === item);
      const n = Number(parts);
      if (!it || !it.splits.includes(n)) return json(res, 400, { error: { code: "bad_order", message: "Unknown item or split" } });
      if (it.total % n) return json(res, 400, { error: { code: "bad_split", message: "The price does not split evenly" } });
      const s = await subs.createPlan({ amount: String(it.total / n), interval: "month", periods: n, memo: `${it.title} (${n} parts)`, orderId: it.id });
      orders.set(s.id, { item: it.id, parts: n, paid: 0, behind: false, done: false });
      return json(res, 200, { subscription: s.id, part: String(it.total / n), parts: n });
    }
    const m = req.url.match(/^\/order\/(sub_[A-Za-z0-9]+)$/);
    if (req.method === "GET" && m) return orders.has(m[1]) ? json(res, 200, orders.get(m[1])) : json(res, 404, { error: { code: "not_found", message: "No such order" } });
    return subs.handler(req, res);
  };
  handler.subs = subs;
  return handler;
};
