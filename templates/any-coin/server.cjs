// Priced in yen, paid in any coin: the chain's own coin, a token, or JPYC. No coin's issuer can stop the shop.
// The buyer's coins go straight to an address of the order's own; nothing here holds them.
const { createCoinCheckout } = require("../../server/coin-checkout.cjs");
const { fixedRates } = require("../../server/rates.cjs");
const { json, body } = require("../one-time/server.cjs");

const PRODUCTS = {
  "voice-pack": { name: "Voice pack (30 lines)", yen: 1200 },
  "one-line": { name: "One voice line", yen: 3000 },
};

module.exports = function anyCoin(chain, { note } = {}) {
  const checkout = createCoinCheckout({
    provider: chain.provider, chainId: chain.chainId, gasWallet: chain.gasWallet,
    payeeKey: chain.payeeKey, payee: chain.payee, // your xpub (an address per order), or one fixed address
    coinPay: chain.coinPay, splitter: chain.splitter, // the two deployed contracts (scripts/deploy-coinpay.cjs, deploy-splitter.cjs)
    assets: [
      { symbol: chain.coinSymbol || "POL", native: true, decimals: 18, rateAs: "POL" }, // the chain's own coin
      chain.weth && { symbol: "WETH", token: chain.weth, decimals: 18, rateAs: "ETH" },
      { symbol: "JPYC", token: chain.token, decimals: chain.decimals, yen: true, eip3009: { name: chain.tokenName, version: chain.tokenVersion } }, // one unit is one yen; one signature, no gas
    ].filter(Boolean),
    // What a coin is worth in yen is your decision. Locally: fixed numbers. On a real chain use two sources that must agree:
    //   agreeingRates([chainlinkRates({ provider, feeds: POLYGON_FEEDS }), yourOtherSource])   (server/rates.cjs)
    rates: chain.rates || fixedRates({ POL: "80", ETH: "480000" }),
    feeYen: "1", feeRecipient: chain.feeRecipient,
    onPaid: (inv) => note && note(`paid ${inv.amountYen} yen in ${inv.paid.amount} ${inv.paid.symbol} for ${inv.orderId} to ${inv.payee}`),
  });
  checkout.watch(3000);
  return async function handler(req, res) {
    if (req.method === "GET" && req.url === "/products") return json(res, 200, Object.entries(PRODUCTS).map(([id, p]) => ({ id, name: p.name, yen: p.yen })));
    if (req.method === "POST" && req.url === "/order") {
      const { product } = await body(req);
      const p = PRODUCTS[product];
      if (!p) return json(res, 400, { error: { code: "bad_request", message: "Unknown product" } });
      const inv = await checkout.createInvoice({ amount: String(p.yen), orderId: product, memo: p.name }); // the price comes from here, never from the page
      return json(res, 200, { invoice: inv.id });
    }
    return checkout.handler(req, res);
  };
};
