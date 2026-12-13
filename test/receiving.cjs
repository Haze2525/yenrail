// A new receiving address per order (payeeKey): buyers cannot list the shop's other customers from the address they paid.
const { expect } = require("chai");
const { ethers, network } = require("hardhat");
const Yenrail = require("../sdk/yenrail.js");
const { createCheckout } = require("../server/checkout.cjs");
const { createReceiving, xpubFromPhrase, receivingWallets, GAP } = require("../server/receiving.cjs");
const { yen } = require("./helpers.cjs");

const PHRASE = "test test test test test test test test test test test junk";

describe("Receiving addresses (a new one per order)", () => {
  let token, splitter, buyer, fan, gas, project;
  const mem = () => {
    const m = new Map();
    return { get: (k) => m.get(k) || null, set: (k, v) => void m.set(k, v), list: () => [...m.values()] };
  };
  const checkoutWith = (extra = {}) =>
    createCheckout(Object.assign({ token: token.target, tokenName: "JPY Coin", tokenVersion: "1", decimals: 18, chainId: 31337, symbol: "JPYC",
      payeeKey: xpubFromPhrase(PHRASE), provider: ethers.provider, gasWallet: gas, splitter: splitter.target, fee: "1", feeRecipient: project.address,
      apiKey: "k".repeat(20), fromBlock: 0, walletUrl: "https://wallet.example/" }, extra));
  const sdk = (signer) => Yenrail({ token: token.target, tokenName: "JPY Coin", tokenVersion: "1", decimals: 18, chainId: 31337, provider: network.provider, account: signer.address, pollMs: 5 });
  async function pay(checkout, inv, signer) {
    const v = checkout.publicView(inv);
    const d = await sdk(signer).signSplit({ splitter: v.splitter, orderId: inv.id, payee: v.payee, amount: v.amount, fee: v.fee, feeRecipient: v.feeRecipient });
    return checkout.submit({ invoiceId: inv.id, payer: d.payer, validBefore: d.validBefore, sig: d.sig });
  }

  beforeEach(async () => {
    [buyer, fan, gas, project] = await ethers.getSigners();
    token = await (await ethers.getContractFactory("MockToken")).deploy();
    splitter = await (await ethers.getContractFactory("PaySplitter")).deploy();
    await token.mint(buyer.address, yen(100000));
    await token.mint(fan.address, yen(100000));
  });

  it("the server takes an xpub only: a private key or junk is refused", async () => {
    const xprv = ethers.HDNodeWallet.fromPhrase(PHRASE, undefined, "m/44'/60'/0'/7").extendedKey;
    expect(() => checkoutWith({ payeeKey: xprv })).to.throw(/private key/);
    expect(() => checkoutWith({ payeeKey: "xpub-nonsense" })).to.throw(/extended public key/);
    expect(() => checkoutWith({ payeeKey: undefined })).to.throw(/payee/);
  });

  it("every invoice and payment link gets an address of its own, never one handed out before", async () => {
    const checkout = checkoutWith();
    const a = await checkout.createInvoice({ amount: "1200" });
    const b = await checkout.createInvoice({ amount: "1200" });
    const l = await checkout.createLink({ amount: "500" });
    const seen = new Set([a.payee, b.payee, l.payee].map((x) => x.toLowerCase()));
    expect(seen.size).to.equal(3);
    expect(checkout.publicView(a).payee).to.equal(a.payee);
    expect(l.url).to.contain(l.payee);
  });

  it("two buyers pay; each payment lands at its own address, and neither address shows the other buyer", async () => {
    const checkout = checkoutWith();
    const a = await checkout.createInvoice({ amount: "1200" });
    const b = await checkout.createInvoice({ amount: "3000" });
    expect((await pay(checkout, a, buyer)).status).to.equal("paid");
    expect((await pay(checkout, b, fan)).status).to.equal("paid");
    expect(await token.balanceOf(a.payee)).to.equal(yen(1199));
    expect(await token.balanceOf(b.payee)).to.equal(yen(2999));
    // what anyone sees on the address the first buyer paid: one payment, from that buyer only
    const paid = splitter.interface.getEvent("Paid").topicHash;
    const at = (addr) => ethers.provider.getLogs({ address: splitter.target, fromBlock: 0, topics: [paid, null, null, ethers.zeroPadValue(addr, 32)] });
    const logsA = await at(a.payee);
    expect(logsA.length).to.equal(1);
    expect(splitter.interface.parseLog(logsA[0]).args.payer).to.equal(buyer.address);
    // the shop still sees both, and its balance is the sum
    const list = await checkout.api.payments({ limit: 10 });
    expect(list.counts.paid).to.equal(2);
    expect((await checkout.api.shop()).balance).to.equal("4198");
    expect((await checkout.api.shop()).receiving).to.equal("per_order");
    expect((await checkout.api.shop()).addressesUsed).to.be.greaterThan(1);
  });

  it("a signature for another address (the shop's main one, or another order's) does not pay the invoice", async () => {
    const checkout = checkoutWith();
    const a = await checkout.createInvoice({ amount: "1200" });
    const b = await checkout.createInvoice({ amount: "1200" });
    const v = checkout.publicView(a);
    const d = await sdk(buyer).signSplit({ splitter: v.splitter, orderId: a.id, payee: b.payee, amount: v.amount, fee: v.fee, feeRecipient: v.feeRecipient });
    let code = null;
    try {
      await checkout.submit({ invoiceId: a.id, payer: d.payer, validBefore: d.validBefore, sig: d.sig });
    } catch (e) {
      code = e.code;
    }
    expect(code).to.equal("rejected");
    expect(await token.balanceOf(b.payee)).to.equal(0n);
  });

  it("the index survives a restart through the store, and the owner's phrase gives the keys of the same addresses", async () => {
    const store = mem();
    const c1 = checkoutWith({ store });
    const first = await c1.createInvoice({ amount: "100" });
    const c2 = checkoutWith({ store });
    const second = await c2.createInvoice({ amount: "100" });
    expect(second.payeeIndex).to.equal(first.payeeIndex + 1);
    const keys = receivingWallets(PHRASE, 2);
    expect(keys.map((w) => w.address)).to.deep.equal([first.payee, second.payee]);
  });

  it("with the counter lost, payments to the first addresses are still found (the gap)", async () => {
    const r = createReceiving(xpubFromPhrase(PHRASE), mem());
    expect((await r.known()).length).to.equal(GAP);
    expect((await r.used()).length).to.equal(0);
  });

  it("one customer, one address: the same id always pays it; another customer, another address", async () => {
    const checkout = checkoutWith({ store: mem() });
    const a = await checkout.createInvoice({ amount: "1200", customer: "user-1" });
    const b = await checkout.createInvoice({ amount: "300", customer: "user-1" });
    const c = await checkout.createInvoice({ amount: "500", customer: "user-2" });
    const d = await checkout.createInvoice({ amount: "500" });
    expect(a.payee).to.equal(b.payee);
    expect(new Set([a.payee, c.payee, d.payee]).size).to.equal(3);
    for (const [inv, who] of [[a, buyer], [b, buyer], [c, fan]]) expect((await pay(checkout, inv, who)).status).to.equal("paid");
    expect(await token.balanceOf(a.payee)).to.equal(yen(1199 + 299));
    expect((await checkout.api.payments({ limit: 10 })).counts.paid).to.equal(3);
    let code = null;
    try {
      await createCheckout({ token: token.target, tokenName: "JPY Coin", tokenVersion: "1", decimals: 18, chainId: 31337, payee: fan.address, provider: ethers.provider }).createInvoice({ amount: "1", customer: "x" });
    } catch (e) {
      code = e.code;
    }
    expect(code).to.equal("bad_request");
  });

  it("a changed key keeps the earlier key's addresses in the lists and the balance (formerPayeeKeys)", async () => {
    const store = mem();
    const oldKey = xpubFromPhrase(PHRASE);
    const first = checkoutWith({ store, payeeKey: oldKey });
    const a = await first.createInvoice({ amount: "1200" });
    await pay(first, a, buyer);
    const newKey = xpubFromPhrase(ethers.Wallet.createRandom().mnemonic.phrase);
    const second = checkoutWith({ store, payeeKey: newKey, formerPayeeKeys: [oldKey] });
    const b = await second.createInvoice({ amount: "300" });
    expect(b.payee).to.not.equal(a.payee);
    await pay(second, b, fan);
    expect((await second.api.payments({ limit: 10 })).counts.paid).to.equal(2);
    expect((await second.api.shop()).balance).to.equal("1498");
  });

  it("a customer id is kept only as a keyed hash: trying ids against the store finds nothing without its secret", async () => {
    const store = mem();
    const checkout = checkoutWith({ store });
    await checkout.createInvoice({ amount: "100", customer: "1234" });
    const keys = [];
    for (const v of store.list()) if (v && v.id) keys.push(v.id);
    expect(keys.some((k) => k === "rcv_secret")).to.equal(true);
    const plain = require("node:crypto").createHash("sha256").update("1234").digest("hex").slice(0, 32);
    expect(JSON.stringify(store.list())).to.not.include(plain).and.not.include("1234\"");
  });

  it("verify: the store against the chain (a record changed to paid is found; a payment the store missed is put back)", async () => {
    const store = mem();
    const checkout = checkoutWith({ store, fromBlock: 0 });
    const a = await checkout.createInvoice({ amount: "500" });
    const b = await checkout.createInvoice({ amount: "300" });
    const c = await checkout.createInvoice({ amount: "200" });
    await pay(checkout, a, buyer);
    await pay(checkout, b, buyer);
    expect((await checkout.api.verify()).problems).to.deep.equal([]);
    // someone edits the store: c "paid" with no payment; b's record lost
    store.set(c.id, Object.assign({}, store.get(c.id), { status: "paid", txHash: "0x" + "ab".repeat(32) }));
    store.set(b.id, Object.assign({}, store.get(b.id), { status: "open", txHash: null, paidAt: null }));
    const r = await checkout.api.verify();
    expect(r.problems.map((p) => [p.invoiceId, p.problem])).to.deep.equal([[c.id, "paid_in_store_only"]]);
    expect(r.fixed).to.deep.equal([b.id]);
    expect(store.get(b.id).status).to.equal("paid");
  });
});
