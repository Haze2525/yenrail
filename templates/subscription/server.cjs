// Subscriptions: the buyer signs once; each period is collected once, in its own window, to an address of its own.
// A missed period is skipped, never charged late. The buyer cancels with a signature; the shop with cancel(id).
const { createSubscriptions } = require("../../server/subscriptions.cjs");
const { json, body } = require("../one-time/server.cjs");

const PLANS = [
  { id: "basic", title: "Fan club: basic", amount: "500", interval: "month", periods: 12 },
  { id: "plus", title: "Fan club: plus (weekly voice letter)", amount: "300", interval: "week", periods: 52 },
];

module.exports = function subscription(chain, { onEvent } = {}) {
  const subs = createSubscriptions({
    contract: chain.subscriptions,
    payeeKey: chain.payeeKey, payee: chain.payee,
    token: chain.token, tokenName: chain.tokenName, tokenVersion: chain.tokenVersion, decimals: chain.decimals, chainId: chain.chainId, symbol: "JPYC",
    provider: chain.provider, gasWallet: chain.gasWallet, // sends the buyer's signatures and collects each period; it is also each plan's canceller
    fee: "1", feeRecipient: chain.feeRecipient,
    onEvent: (type, s, extra) => onEvent && onEvent(type, s, extra), // subscription.begun | collected | missed | cancelled | completed
  });
  subs.watch(3000);

  const handler = async function (req, res) {
    if (req.method === "GET" && req.url === "/plans") return json(res, 200, PLANS);
    if (req.method === "POST" && req.url === "/subscribe") {
      const { plan } = await body(req);
      const p = PLANS.find((x) => x.id === plan);
      if (!p) return json(res, 404, { error: { code: "no_plan", message: "Unknown plan" } });
      // customer: your signed-in buyer's id puts all of their subscriptions at one address of their own
      const s = await subs.createPlan({ amount: p.amount, interval: p.interval, periods: p.periods, memo: p.title, orderId: p.id, customer: undefined });
      return json(res, 200, { subscription: s.id });
    }
    return subs.handler(req, res); // GET /subscription/:id, POST /prepare, /begin, GET /subscription/:id/cancel, POST /cancel
  };
  handler.subs = subs;
  return handler;
};
