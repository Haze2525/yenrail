// The part every one-time template shares: a checkout paid to an address per order (or per customer), with the
// buyer's tokens moving straight to the shop. Copy it with the template; on Polygon leave out token, tokenName,
// tokenVersion and decimals (the JPYC preset) and give rpcUrl.
const { createCheckout } = require("../server/checkout.cjs");

module.exports = function shopCheckout(chain, extra = {}) {
  const checkout = createCheckout(Object.assign({
    payeeKey: chain.payeeKey, payee: chain.payee, // your xpub (scripts/receiving-key.cjs), or one fixed address
    token: chain.token, tokenName: chain.tokenName, tokenVersion: chain.tokenVersion, decimals: chain.decimals, chainId: chain.chainId, symbol: "JPYC",
    provider: chain.provider, gasWallet: chain.gasWallet,
    splitter: chain.splitter, fee: "1", feeRecipient: chain.feeRecipient,
  }, extra));
  checkout.watch(3000);
  return checkout;
};
