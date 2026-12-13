// What the December 2026 audit found, pinned: each test failed before its fix.
const { expect } = require("chai");
const { ethers } = require("hardhat");
const { time } = require("@nomicfoundation/hardhat-network-helpers");
const { createCheckout } = require("../server/checkout.cjs");
const { createCoinCheckout } = require("../server/coin-checkout.cjs");
const { createLimiter } = require("../server/limit.cjs");
const { fixedRates } = require("../server/rates.cjs");
const { yen } = require("./helpers.cjs");

const AUTH = [
  { name: "from", type: "address" }, { name: "to", type: "address" }, { name: "value", type: "uint256" },
  { name: "validAfter", type: "uint256" }, { name: "validBefore", type: "uint256" }, { name: "nonce", type: "bytes32" },
];
const codeOf = async (p) => {
  try {
    await p;
  } catch (e) {
    return e.code;
  }
  return null;
};
const memory = () => {
  const m = new Map();
  return { get: (id) => m.get(id) || null, set: (id, v) => void m.set(id, v), del: (id) => void m.delete(id), list: (p = "") => [...m.entries()].filter(([k]) => k.startsWith(p)).map(([, v]) => v) };
};

describe("Audit 2026-12", () => {
  let token, splitter, payer, shop, gas, project, other;
  const DAY = 86400;
  /** The payer sends a PaySplitter payment themselves, with a fee and a fee recipient of their choosing. */
  async function payDirect(from, payee, ref, amount, feeTo, fee) {
    const nonce = await splitter.nonceOf(payee, ref, feeTo, fee);
    const validBefore = (await time.latest()) + 3600;
    const sig = ethers.Signature.from(await from.signTypedData({ name: "JPY Coin", version: "1", chainId: 31337, verifyingContract: token.target }, { ReceiveWithAuthorization: AUTH }, { from: from.address, to: splitter.target, value: amount, validAfter: 0, validBefore, nonce }));
    const tx = await splitter.connect(from).pay({ token: token.target, payer: from.address, payee, amount, ref, feeRecipient: feeTo, fee }, { validAfter: 0, validBefore, v: sig.v, r: sig.r, s: sig.s });
    await tx.wait();
    return tx.hash;
  }
  const shopCheckout = (extra = {}) => createCheckout(Object.assign({ token: token.target, tokenName: "JPY Coin", tokenVersion: "1", decimals: 18, chainId: 31337, symbol: "JPYC", payee: shop.address, provider: ethers.provider, gasWallet: gas, splitter: splitter.target, fee: "1", feeRecipient: project.address, store: memory(), fromBlock: 0 }, extra));

  beforeEach(async () => {
    [payer, shop, gas, project, other] = await ethers.getSigners();
    token = await (await ethers.getContractFactory("MockToken")).deploy();
    splitter = await (await ethers.getContractFactory("PaySplitter")).deploy();
    await token.mint(payer.address, yen(100000));
  });

  it("shop checkout: a payment whose fee goes back to the payer does not pay the invoice", async () => {
    const checkout = shopCheckout({ apiKey: "k".repeat(24) });
    const inv = await checkout.createInvoice({ amount: "1200" });
    const txHash = await payDirect(payer, shop.address, ethers.id(inv.id), yen(1200), payer.address, yen(1200) - 1n);
    expect(await token.balanceOf(shop.address)).to.equal(1n);
    expect(await codeOf(checkout.confirm({ invoiceId: inv.id, txHash }))).to.equal("not_paid");
    expect((await checkout.get(inv.id)).status).to.equal("open");
    // the shop's own books: the invoice stays unpaid, and the transfer shows as what reached the shop
    const v = await checkout.api.verify();
    expect(v.fixed).to.deep.equal([]);
    expect((await checkout.get(inv.id)).status).to.equal("open");
    const list = await checkout.api.payments({});
    expect(list.data.find((p) => p.id === inv.id).status).to.equal("open");
    expect(list.data.filter((p) => p.status === "paid").map((p) => p.amount)).to.deep.equal(["0.000000000000000001"]);
    // a fee above the shop's, to the shop's own recipient, is refused as well
    const inv2 = await checkout.createInvoice({ amount: "500" });
    const tx2 = await payDirect(payer, shop.address, ethers.id(inv2.id), yen(500), project.address, yen(400));
    expect(await codeOf(checkout.confirm({ invoiceId: inv2.id, txHash: tx2 }))).to.equal("not_paid");
    // and the honest payment still pays
    const inv3 = await checkout.createInvoice({ amount: "500" });
    const tx3 = await payDirect(payer, shop.address, ethers.id(inv3.id), yen(500), project.address, yen(1));
    expect((await checkout.confirm({ invoiceId: inv3.id, txHash: tx3 })).status).to.equal("paid");
  });

  it("a payment link: a fee to an unknown relay is not counted as received; the shop's own relay's fee is", async () => {
    const mk = (extra) => shopCheckout(Object.assign({ apiKey: "k".repeat(24), walletUrl: "https://wallet.example/" }, extra));
    const checkout = mk({ relays: [other.address] });
    const link = await checkout.api.createLink({ amount: "800" });
    await payDirect(payer, shop.address, ethers.id(link.id), yen(800), payer.address, yen(800) - 1n); // the customer's own "relay"
    let l = await checkout.api.link(link.id);
    expect(l.count).to.equal(1);
    expect(l.total).to.equal("0.000000000000000001");
    const link2 = await checkout.api.createLink({ amount: "800" });
    await payDirect(payer, shop.address, ethers.id(link2.id), yen(800), other.address, yen(1)); // through the shop's relay
    await time.increase(2);
    await new Promise((r) => setTimeout(r, 1100)); // the ledger is gathered at most once a second
    l = await checkout.api.link(link2.id);
    expect(l.total).to.equal("800");
    expect(await codeOf(checkout.api.link("lnk_nope"))).to.equal("not_found");
  });

  it("anyone may pay an invoice someone else reserved", async () => {
    const checkout = shopCheckout({ splitter: undefined, fee: undefined, feeRecipient: undefined });
    const inv = await checkout.createInvoice({ amount: "300" });
    // a stranger with no tokens signs ahead: the invoice is "reserved" in their name
    const validBefore = (await time.latest()) + 3600;
    const sign = async (who) => ethers.Signature.from(await who.signTypedData({ name: "JPY Coin", version: "1", chainId: 31337, verifyingContract: token.target }, { TransferWithAuthorization: AUTH }, { from: who.address, to: shop.address, value: yen(300), validAfter: 0, validBefore, nonce: inv.nonce }));
    const s1 = await sign(other);
    expect((await checkout.reserve({ invoiceId: inv.id, payer: other.address, validBefore, sig: { v: s1.v, r: s1.r, s: s1.s } })).status).to.equal("reserved");
    // the real buyer sends the transfer from their own wallet and reports it
    const s2 = await sign(payer);
    const tx = await token.connect(payer).transferWithAuthorization(payer.address, shop.address, yen(300), 0, validBefore, inv.nonce, s2.v, s2.r, s2.s);
    await tx.wait();
    const paid = await checkout.confirm({ invoiceId: inv.id, txHash: tx.hash });
    expect(paid.status).to.equal("paid");
    expect(paid.payer).to.equal(payer.address);
  });

  it("any-coin checkout: a fee the payer names for themselves leaves the invoice unpaid, and cannot block the real payment", async () => {
    const pay = await (await ethers.getContractFactory("CoinPay")).deploy();
    const checkout = createCoinCheckout({ payee: shop.address, provider: ethers.provider, chainId: 31337, coinPay: pay.target, assets: [{ symbol: "POL", native: true, decimals: 18 }], rates: fixedRates({ POL: 100 }), feeYen: "1", feeRecipient: project.address });
    const inv = await checkout.createInvoice({ amount: "1200" });
    const q = await checkout.quote(inv.id);
    const amount = BigInt(q.options[0].amountRaw);
    const bad = await pay.connect(other).payNative(shop.address, q.ref, other.address, amount - 1n, { value: amount });
    await bad.wait();
    expect(await codeOf(checkout.confirm({ invoiceId: inv.id, txHash: bad.hash }))).to.equal("not_paid");
    expect((await checkout.get(inv.id)).status).to.equal("open");
    expect((await checkout.get(inv.id)).unmatched[0].amount).to.equal("0.000000000000000001");
    // the buyer's own transaction, exactly as quoted, still goes through (the stranger's did not use it up)
    const good = await payer.sendTransaction(Object.assign({}, q.options[0].tx));
    await good.wait();
    expect((await checkout.confirm({ invoiceId: inv.id, txHash: good.hash })).status).to.equal("paid");
    // the same payment sent twice is still refused
    await expect(payer.sendTransaction(Object.assign({}, q.options[0].tx))).to.be.reverted;
  });

  it("escrow: a deal with rejections must leave the payee a day to redo the work", async () => {
    const escrow = await (await ethers.getContractFactory("ServiceEscrow")).deploy(token.target, yen(1000000), ethers.ZeroAddress, 0);
    await token.connect(payer).approve(escrow.target, yen(100000));
    const terms = (over) => Object.assign({ payee: other.address, amount: yen(10000), feeRecipient: ethers.ZeroAddress, fee: 0, deliverWithin: 7 * DAY, reviewPeriod: 7 * DAY, revisionPeriod: DAY, rejects: 1, ref: ethers.id("x") }, over);
    await expect(escrow.connect(payer).open(terms({ revisionPeriod: 0 }))).to.be.revertedWithCustomError(escrow, "BadParams");
    await expect(escrow.connect(payer).open(terms({ revisionPeriod: DAY - 1 }))).to.be.revertedWithCustomError(escrow, "BadParams");
    await escrow.connect(payer).open(terms({ revisionPeriod: 0, rejects: 0 })); // no rejections: nothing to redo
    await escrow.connect(payer).open(terms({}));
    await escrow.connect(other).accept(2);
    await time.increase(6 * DAY);
    await escrow.connect(other).markDelivered(2, ethers.id("the work"));
    await time.increase(2 * DAY); // past the delivery date, inside the review
    await escrow.connect(payer).reject(2);
    await expect(escrow.connect(payer).reclaim(2)).to.be.revertedWithCustomError(escrow, "TooEarly");
    await escrow.connect(other).markDelivered(2, ethers.id("the work, again"));
  });

  it("escrow: an escrow cannot be made with half a project fee, and nobody can be made payer who cannot be one", async () => {
    const F = await ethers.getContractFactory("ServiceEscrow");
    await expect(F.deploy(token.target, yen(1000), ethers.ZeroAddress, 1)).to.be.reverted; // a fee with nobody to receive it
    await expect(F.deploy(token.target, yen(1000), project.address, 0)).to.be.reverted; // a recipient with no fee
    await expect(F.deploy(token.target, 10, project.address, 11)).to.be.reverted; // a fee no deal could carry
    const next = ethers.getCreateAddress({ from: payer.address, nonce: await ethers.provider.getTransactionCount(payer.address) });
    await expect(F.deploy(token.target, yen(1000), next, 1)).to.be.reverted; // the escrow as its own fee recipient
    const escrow = await F.deploy(token.target, yen(1000000), ethers.ZeroAddress, 0);
    const { OFFER_TYPES } = require("./helpers.cjs");
    const domain = { name: "ServiceEscrow", version: "1", chainId: 31337, verifyingContract: escrow.target };
    const t = { payee: other.address, amount: yen(100), feeRecipient: ethers.ZeroAddress, fee: 0, deliverWithin: DAY, reviewPeriod: DAY, revisionPeriod: DAY, rejects: 1, ref: ethers.id("p") };
    const deadline = (await time.latest()) + 3600;
    for (const who of [ethers.ZeroAddress, escrow.target]) {
      const offerSig = await other.signTypedData(domain, OFFER_TYPES, { payer: who, terms: t, offerDeadline: deadline });
      await expect(escrow.openWithSignatures(who, t, deadline, offerSig, 0, deadline, { v: 27, r: ethers.ZeroHash, s: ethers.ZeroHash })).to.be.revertedWithCustomError(escrow, "BadParams");
    }
  });

  it("the register's key makes payment links and reads them, and nothing else", async () => {
    const checkout = shopCheckout({ apiKey: "a".repeat(24), registerKey: "r".repeat(24), walletUrl: "https://wallet.example/" });
    const call = (method, url, key, body) =>
      new Promise((resolve) => {
        const res = { headers: {}, setHeader(k, v) { this.headers[k] = v; }, end(s) { resolve({ status: this.statusCode, body: s ? JSON.parse(s) : null }); } };
        checkout.handler({ method, url, headers: { authorization: "Bearer " + key }, body: body || {}, socket: {} }, res);
      });
    const made = await call("POST", "/v1/links", "r".repeat(24), { amount: "500" });
    expect(made.status).to.equal(200);
    expect((await call("GET", "/v1/links/" + made.body.id, "r".repeat(24))).body.count).to.equal(0);
    for (const [m, u] of [["GET", "/v1/payments"], ["GET", "/v1/shop"], ["GET", "/v1/customers"], ["POST", "/v1/refunds"], ["POST", "/v1/invoices"], ["GET", "/v1/events"]]) {
      const r = await call(m, u, "r".repeat(24), {});
      expect(r.status, m + " " + u).to.equal(403);
      expect(r.body.error.code).to.equal("register_only");
    }
    expect((await call("GET", "/v1/shop", "a".repeat(24))).status).to.equal(200);
    expect(() => shopCheckout({ apiKey: "a".repeat(24), registerKey: "a".repeat(24) })).to.throw();
  });

  it("the rate limit counts the address the proxy saw, not one the client wrote", async () => {
    const lim = createLimiter({ perMinute: 2, trustProxy: true });
    const req = (xff) => ({ headers: { "x-forwarded-for": xff }, socket: { remoteAddress: "10.0.0.1" } });
    // the client writes a new first entry every time; the proxy appends the real address
    expect(lim.over(req("1.1.1.1, 203.0.113.7"))).to.equal(false);
    expect(lim.over(req("2.2.2.2, 203.0.113.7"))).to.equal(false);
    expect(lim.over(req("3.3.3.3, 203.0.113.7"))).to.equal(true);
    const two = createLimiter({ perMinute: 1, trustProxy: 2 });
    expect(two.over(req("9.9.9.9, 203.0.113.7, 10.0.0.2"))).to.equal(false);
    expect(two.over(req("8.8.8.8, 203.0.113.7, 10.0.0.2"))).to.equal(true);
  });
});
