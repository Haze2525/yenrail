// The passkey wallet as the shop's wallet: its receiving key is the one the server and the scripts use, and it signs
// from a shop receiving address only a plain transfer it was shown, never a payment to a contract.
const { expect } = require("chai");
const { ethers } = require("ethers");
const C = require("../wallet/core.js");
const { xpubFromPhrase, receivingWallets, createReceiving, RANGES } = require("../server/receiving.cjs");

describe("Passkey wallet: the shop's receiving key", () => {
  const key = ethers.id("a wallet key for the test");
  const cfg = { chainId: 137, tokens: [{ address: "0xE7C3D8C9a439feDe00D2600032D5dB0Be71C3c29", symbol: "JPYC", name: "JPY Coin", version: "1", decimals: 18 }], splitters: [] };
  const me = new ethers.Wallet(key).address;
  const typed = (primaryType, from, to) => ({
    domain: { name: "JPY Coin", version: "1", chainId: 137, verifyingContract: cfg.tokens[0].address },
    types: { [primaryType]: C.TYPES[primaryType] }, primaryType,
    message: { from, to, value: "100", validAfter: "0", validBefore: "9999999999", nonce: ethers.id("n") },
  });

  it("is the same key every time, and the server and the scripts make the same addresses from it", async () => {
    const phrase = C.shopPhrase(key);
    expect(phrase.split(" ")).to.have.length(12);
    expect(C.shopPhrase(key)).to.equal(phrase);
    expect(C.shopPhrase(ethers.id("another key"))).to.not.equal(phrase);
    expect(C.shopXpub(key)).to.equal(xpubFromPhrase(phrase));
    const recs = new Map();
    const store = { get: (id) => recs.get(id) || null, set: (id, v) => void recs.set(id, v) };
    const server = createReceiving(C.shopXpub(key), store, RANGES.checkout);
    const first = await server.take();
    expect(first.address).to.equal(C.shopAddresses(key, 1, RANGES.checkout)[0].address);
    expect(C.shopAddresses(key, 3, RANGES.subscriptions)[2].address).to.equal(receivingWallets(phrase, 3, undefined, RANGES.subscriptions)[2].address);
  });

  it("signs a plain transfer from a shop address only when that address is the wallet's", () => {
    const shopAddr = C.shopAddresses(key, 1, 0)[0].address;
    const other = ethers.Wallet.createRandom().address;
    const ok = C.describe(typed("TransferWithAuthorization", shopAddr, other), null, cfg, me, (a) => a.toLowerCase() === shopAddr.toLowerCase());
    expect(ok).to.include({ ok: true, kind: "transfer", fromShop: true, from: shopAddr, to: other });
    expect(C.describe(typed("TransferWithAuthorization", shopAddr, other), null, cfg, me).error).to.equal("not_me");
    expect(C.describe(typed("TransferWithAuthorization", other, shopAddr), null, cfg, me, () => false).error).to.equal("not_me");
    // a receiveWithAuthorization (a payment through a contract) is never signed for a shop address
    expect(C.describe(typed("ReceiveWithAuthorization", shopAddr, other), null, cfg, me, () => true).error).to.equal("not_me");
    expect(C.describe(typed("TransferWithAuthorization", me, other), null, cfg, me).fromShop).to.equal(false);
  });
});
