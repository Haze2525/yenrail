// The passkey wallet signs a ServiceEscrow deal (the payee's offer, the payer's deposit, each step) only for the escrow
// contracts it knows, shows it in full, and what it signs works on chain. It also signs plain text (personal_sign),
// never a hash or raw bytes.
const { expect } = require("chai");
const { ethers } = require("hardhat");
const { time } = require("@nomicfoundation/hardhat-network-helpers");
const C = require("../wallet/core.js");
const { DAY, yen, Act, Status, OFFER_TYPES, ACTION_TYPES, AUTH, vrs, deploy, domains, terms } = require("./helpers.cjs");

describe("Passkey wallet: escrow deals and text messages", () => {
  let token, escrow, payer, payee, relayer, other, cfg, d;
  // what a page sends: plain JSON, numbers as strings, with the EIP712Domain type
  const asPage = (domain, types, primaryType, message) =>
    JSON.parse(JSON.stringify({ domain, types: Object.assign({ EIP712Domain: [] }, types), primaryType, message }, (k, v) => (typeof v === "bigint" ? v.toString() : v)));

  beforeEach(async () => {
    [payer, payee, relayer, other] = await ethers.getSigners();
    ({ token, escrow } = await deploy());
    await token.mint(payer.address, yen(20000));
    d = await domains(escrow, token);
    cfg = { chainId: Number(d.escrow.chainId), tokens: [{ address: token.target, name: "JPY Coin", version: "1", symbol: "JPYC", decimals: 18 }], splitters: [], escrows: [escrow.target] };
  });

  async function offerFor(t) {
    const offerDeadline = (await time.latest()) + 14 * DAY;
    const offer = { payer: payer.address, terms: { payee: payee.address, feeRecipient: other.address, ...t }, offerDeadline };
    return { offer, page: asPage(d.escrow, OFFER_TYPES, "Offer", offer), digest: ethers.TypedDataEncoder.hash(d.escrow, OFFER_TYPES, offer) };
  }

  it("a site's receiving key: the site derives the addresses from the public half, only the wallet has the keys, and sites differ", async () => {
    const key = C.deriveKey(ethers.getBytes(ethers.id("prf output for the test")));
    const xpubA = C.siteXpub(key, "https://shop-a.example");
    const xpubB = C.siteXpub(key, "https://shop-b.example");
    expect(xpubA).to.not.equal(xpubB);
    const node = ethers.HDNodeWallet.fromExtendedKey(xpubA);
    expect(node.privateKey).to.equal(undefined); // the site gets no key
    const mine = C.siteAddresses(key, "https://shop-a.example", 3, true);
    for (const a of mine) expect(node.deriveChild(a.index).address).to.equal(a.address);
    expect(C.siteAddresses(key, "https://shop-a.example", 1, false, 7)[0].address).to.equal(node.deriveChild(7).address);
    // the other site's addresses are not among them
    const other = C.siteAddresses(key, "https://shop-b.example", 3).map((a) => a.address);
    expect(mine.some((a) => other.includes(a.address))).to.equal(false);
    expect(mine.map((a) => a.address)).to.not.include(new ethers.Wallet(key).address);

    // an offer naming one of them is signed only when the wallet is told it is its own
    const { page } = await offerFor({ amount: yen(10000), fee: yen(101), deliverWithin: 14 * DAY, reviewPeriod: 7 * DAY, revisionPeriod: 5 * DAY, rejects: 2, ref: ethers.id("o") });
    page.message.terms.payee = mine[1].address;
    expect(C.describe(page, null, cfg, new ethers.Wallet(key).address).error).to.equal("not_me");
    const ok = C.describe(page, null, cfg, new ethers.Wallet(key).address, (a) => a.toLowerCase() === mine[1].address.toLowerCase());
    expect(ok).to.include({ ok: true, kind: "offer", payee: mine[1].address });
  });

  it("explains the offer and the deposit, and what it signs opens the deal and moves it on", async () => {
    const t = terms();
    const { offer, page, digest } = await offerFor(t);
    const o = C.describe(page, null, cfg, payee.address);
    expect(o).to.include({ ok: true, kind: "offer", payer: payer.address, payee: payee.address, deliverWithin: 14 * DAY, rejects: 2 });
    expect(o.total).to.equal(yen(10000));
    expect(o.fee).to.equal(yen(500));
    const offerSig = await payee.signTypedData(page.domain, o.signTypes, page.message);

    const validBefore = (await time.latest()) + 3 * DAY;
    const auth = { from: payer.address, to: escrow.target, value: t.amount, validAfter: 0, validBefore, nonce: digest };
    const authPage = asPage(d.token, { ReceiveWithAuthorization: AUTH }, "ReceiveWithAuthorization", auth);
    const hint = JSON.parse(JSON.stringify({ kind: "escrow", offer }, (k, v) => (typeof v === "bigint" ? v.toString() : v)));
    const p = C.describe(authPage, hint, cfg, payer.address);
    expect(p).to.include({ ok: true, kind: "escrow_pay", payee: payee.address, escrow: escrow.target });
    expect(p.total).to.equal(yen(10000));
    const authSig = vrs(await payer.signTypedData(authPage.domain, { ReceiveWithAuthorization: C.TYPES.ReceiveWithAuthorization }, authPage.message));
    await escrow.connect(relayer).openWithSignatures(offer.payer, offer.terms, offer.offerDeadline, offerSig, 0, validBefore, authSig);
    const id = await escrow.dealCount();

    // a step, signed through the wallet's description
    const deliver = { id, act: Act.Deliver, arg: 1n, actor: payee.address, nonce: 0n, deadline: (await time.latest()) + DAY };
    const a = C.describe(asPage(d.escrow, ACTION_TYPES, "Action", deliver), null, cfg, payee.address);
    expect(a).to.include({ ok: true, kind: "action", act: "deliver", id: id.toString() });
    const actPage = asPage(d.escrow, ACTION_TYPES, "Action", deliver);
    const sig = await payee.signTypedData(actPage.domain, a.signTypes, actPage.message);
    await escrow.connect(relayer).actBySig(id, Act.Deliver, 1n, payee.address, 0n, deliver.deadline, sig);
    expect((await escrow.getDeal(id)).status).to.equal(Status.Delivered);
  });

  it("cancels a deposit signed ahead (its own only), and the cancelled signature can no longer open the deal", async () => {
    const t = terms();
    const { offer, page, digest } = await offerFor(t);
    const offerSig = await payee.signTypedData(page.domain, C.describe(page, null, cfg, payee.address).signTypes, page.message);
    const validBefore = (await time.latest()) + 3 * DAY;
    const authPage = asPage(d.token, { ReceiveWithAuthorization: AUTH }, "ReceiveWithAuthorization", { from: payer.address, to: escrow.target, value: t.amount, validAfter: 0, validBefore, nonce: digest });
    const authSig = vrs(await payer.signTypedData(authPage.domain, { ReceiveWithAuthorization: C.TYPES.ReceiveWithAuthorization }, authPage.message));
    const cancelPage = asPage(d.token, { CancelAuthorization: C.TYPES.CancelAuthorization }, "CancelAuthorization", { authorizer: payer.address, nonce: digest });
    const v = C.describe(cancelPage, null, cfg, payer.address);
    expect(v).to.include({ ok: true, kind: "void", nonce: digest });
    expect(C.describe(cancelPage, null, cfg, other.address)).to.include({ ok: false, error: "not_me" });
    const sig = ethers.Signature.from(await payer.signTypedData(cancelPage.domain, v.signTypes, cancelPage.message));
    await token.connect(relayer).cancelAuthorization(payer.address, digest, sig.v, sig.r, sig.s);
    let opened = true;
    try {
      await escrow.connect(relayer).openWithSignatures(offer.payer, offer.terms, offer.offerDeadline, offerSig, 0, validBefore, authSig);
    } catch (e) {
      opened = false;
    }
    expect(opened).to.equal(false);
  });

  it("refuses a deposit whose offer does not match, an unknown escrow, and requests for someone else", async () => {
    const t = terms();
    const { offer, page, digest } = await offerFor(t);
    const validBefore = (await time.latest()) + 3 * DAY;
    const authPage = asPage(d.token, { ReceiveWithAuthorization: AUTH }, "ReceiveWithAuthorization", { from: payer.address, to: escrow.target, value: t.amount, validAfter: 0, validBefore, nonce: digest });
    const hint = (o) => JSON.parse(JSON.stringify({ kind: "escrow", offer: o }, (k, v) => (typeof v === "bigint" ? v.toString() : v)));
    // no hint, or a hint that shows another payee or amount
    expect(C.describe(authPage, null, cfg, payer.address)).to.deep.equal({ ok: false, error: "unverified" });
    expect(C.describe(authPage, hint({ ...offer, terms: { ...offer.terms, payee: other.address } }), cfg, payer.address)).to.deep.equal({ ok: false, error: "unverified" });
    expect(C.describe(authPage, hint({ ...offer, terms: { ...offer.terms, fee: yen(100) } }), cfg, payer.address)).to.deep.equal({ ok: false, error: "unverified" });
    // the escrow is not one this wallet knows: treated as an unknown contract
    expect(C.describe(authPage, hint(offer), { ...cfg, escrows: [] }, payer.address)).to.deep.equal({ ok: false, error: "unknown_contract" });
    // the offer is signed only by its payee; an action only by its actor
    expect(C.describe(page, null, cfg, payer.address)).to.deep.equal({ ok: false, error: "not_me" });
    expect(C.describe(page, null, { ...cfg, escrows: [other.address] }, payee.address)).to.deep.equal({ ok: false, error: "unknown_contract" });
    const act = asPage(d.escrow, ACTION_TYPES, "Action", { id: 1n, act: Act.Release, arg: 0n, actor: payer.address, nonce: 0n, deadline: 1n });
    expect(C.describe(act, null, cfg, payee.address)).to.deep.equal({ ok: false, error: "not_me" });
    const bad = asPage(d.escrow, ACTION_TYPES, "Action", { id: 1n, act: 99, arg: 0n, actor: payer.address, nonce: 0n, deadline: 1n });
    expect(C.describe(bad, null, cfg, payer.address)).to.deep.equal({ ok: false, error: "malformed" });
    const extra = JSON.parse(JSON.stringify(page));
    extra.types.Terms = extra.types.Terms.slice(0, -1);
    expect(C.describe(extra, null, cfg, payee.address)).to.deep.equal({ ok: false, error: "unsupported" });
  });

  it("signs readable text only, and the signature recovers to the wallet", async () => {
    const text = "サイトの財布の登録\nアドレス: " + payer.address.toLowerCase() + "\nnonce: abc123";
    expect(C.describeMessage(text)).to.deep.equal({ ok: true, text });
    expect(C.describeMessage(ethers.hexlify(ethers.toUtf8Bytes(text)))).to.deep.equal({ ok: true, text });
    const sig = await payer.signMessage(C.describeMessage(text).text);
    expect(ethers.verifyMessage(text, sig)).to.equal(payer.address);
    expect(C.describeMessage(ethers.id("x")).ok).to.equal(false); // a 32-byte hash
    expect(C.describeMessage("0x" + "00ff13".repeat(4)).ok).to.equal(false); // raw bytes
    expect(C.describeMessage("x".repeat(2001)).ok).to.equal(false);
    expect(C.describeMessage("").ok).to.equal(false);
    expect(C.describeMessage(123).ok).to.equal(false);
  });
});
