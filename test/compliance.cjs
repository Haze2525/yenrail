// The checks an operator's legal position depends on: who may use the escrow, sanctions screening on every
// relayed call, failing closed when screening is down, and a ceiling on how long the payer can delay payment.
const { expect } = require("chai");
const { ethers, network } = require("hardhat");
const { time } = require("@nomicfoundation/hardhat-network-helpers");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const Yenrail = require("../sdk/yenrail.js");
const { createRelay, addressList, anyOf, payerDays } = require("../server/relay.cjs");
const { DAY, yen, Act, Status, deploy, terms, signOpen, signAct } = require("./helpers.cjs");

describe("Compliance hooks in the reference relayer", () => {
  let escrow, token, payer, payee, platform, relayerSigner, outsider, dir, orders, wallets;
  let eligibleSet, sanctioned, screeningDown;

  const code = async (p) => {
    try {
      await p;
    } catch (e) {
      return e.code;
    }
    return "no_error";
  };
  const make = (over = {}) =>
    createRelay({
      signer: relayerSigner,
      escrow: escrow.target,
      token: token.target,
      wallets: (u) => wallets[u] || null,
      expectedOffer: async (userId, payerAddr, t) => orders.get(t.ref) || null,
      sanctions: async (a) => {
        if (screeningDown) throw new Error("oracle unreachable");
        return sanctioned.has(a.toLowerCase());
      },
      eligible: async (address) => eligibleSet.has(address.toLowerCase()),
      ledgerPath: path.join(dir, "relay.jsonl"),
      ...over,
    });
  const order = (over = {}) => {
    const t = terms({ payee: payee.address, feeRecipient: platform.address, reviewPeriod: 14 * DAY, rejects: 2, ...over });
    orders.set(t.ref, t);
    return t;
  };
  const openData = async (t) => {
    const o = await signOpen({ escrow, token, payer, payee, t });
    return escrow.interface.encodeFunctionData("openWithSignatures", [o.payer, o.t, o.offerDeadline, o.offerSig, o.validAfter, o.validBefore, o.authSig]);
  };
  const actData = async (signer, id, act, arg = 0n) => escrow.interface.encodeFunctionData("actBySig", await signAct({ escrow, token, signer, id, act, arg }));

  beforeEach(async () => {
    [payer, payee, platform, relayerSigner, outsider] = await ethers.getSigners();
    await network.provider.send("hardhat_setBalance", [relayerSigner.address, "0x3635C9ADC5DEA00000"]);
    ({ token, escrow } = await deploy());
    await token.mint(payer.address, yen(500000));
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "escrow-comply-"));
    orders = new Map();
    wallets = { "u-payer": payer.address, "u-payee": payee.address };
    eligibleSet = new Set([payer.address.toLowerCase(), payee.address.toLowerCase()]);
    sanctioned = new Set();
    screeningDown = false;
  });
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

  it("a deal opens only when both parties are eligible (verified, of age, resident, not suspended)", async () => {
    const relay = make();
    eligibleSet.delete(payer.address.toLowerCase());
    expect(await code(relay.send({ to: escrow.target, data: await openData(order()) }, { userId: "u-payer" }))).to.equal("not_eligible");
    eligibleSet.add(payer.address.toLowerCase());
    eligibleSet.delete(payee.address.toLowerCase());
    expect(await code(relay.send({ to: escrow.target, data: await openData(order()) }, { userId: "u-payer" }))).to.equal("not_eligible");
    eligibleSet.add(payee.address.toLowerCase());
    await relay.send({ to: escrow.target, data: await openData(order()) }, { userId: "u-payer" });
    expect((await escrow.getDeal(1)).status).to.equal(Status.Funded);
  });

  it("losing eligibility later never traps funds: an open deal can still be finished through the relayer", async () => {
    const relay = make();
    await relay.send({ to: escrow.target, data: await openData(order()) }, { userId: "u-payer" });
    eligibleSet.clear();
    await relay.send({ to: escrow.target, data: await actData(payee, 1n, Act.Deliver, 1n) }, { userId: "u-payee" });
    await relay.send({ to: escrow.target, data: await actData(payer, 1n, Act.Release) }, { userId: "u-payer" });
    expect((await escrow.getDeal(1)).status).to.equal(Status.Closed);
  });

  it("a party sanctioned after opening: the relayer carries no action, timed release, or push for that deal", async () => {
    const relay = make();
    await relay.send({ to: escrow.target, data: await openData(order()) }, { userId: "u-payer" });
    await relay.send({ to: escrow.target, data: await actData(payee, 1n, Act.Deliver, 1n) }, { userId: "u-payee" });
    sanctioned.add(payee.address.toLowerCase());
    expect(await code(relay.send({ to: escrow.target, data: await actData(payer, 1n, Act.Release) }, { userId: "u-payer" }))).to.equal("sanctioned");
    expect(await code(relay.send({ to: escrow.target, data: await actData(payee, 1n, Act.Refund) }, { userId: "u-payee" }))).to.equal("sanctioned");
    await time.increase(40 * DAY);
    expect(await code(relay.send({ to: escrow.target, data: escrow.interface.encodeFunctionData("releaseAfterReview", [1]) }, { userId: null }))).to.equal("sanctioned");
    expect(await code(relay.send({ to: escrow.target, data: escrow.interface.encodeFunctionData("pushPayout", [payee.address]) }, { userId: null }))).to.equal("sanctioned");
    expect((await escrow.getDeal(1)).status).to.equal(Status.Delivered);
    expect(await token.balanceOf(payee.address)).to.equal(0n);
    // the contract itself has no gatekeeper: the parties keep their own direct path
    await escrow.connect(payee).refund(1);
    expect(await token.balanceOf(payer.address)).to.equal(yen(500000));
  });

  it("when screening is unavailable nothing is relayed (an unanswered check is not a pass)", async () => {
    const relay = make();
    screeningDown = true;
    expect(await code(relay.send({ to: escrow.target, data: await openData(order()) }, { userId: "u-payer" }))).to.equal("screening_unavailable");
    screeningDown = false;
    await relay.send({ to: escrow.target, data: await openData(order()) }, { userId: "u-payer" });
    screeningDown = true;
    expect(await code(relay.send({ to: escrow.target, data: await actData(payee, 1n, Act.Deliver, 1n) }, { userId: "u-payee" }))).to.equal("screening_unavailable");
    expect((await escrow.getDeal(1)).status).to.equal(Status.Funded);
  });

  it("several lists can be combined, and a list kept in a file is re-read when it changes", async () => {
    const file = path.join(dir, "frozen.json");
    fs.writeFileSync(file, JSON.stringify([]));
    const fromFile = addressList(file);
    const fixed = addressList([outsider.address]);
    const check = anyOf(fixed, fromFile);
    expect(await check(outsider.address.toUpperCase().replace("0X", "0x"))).to.equal(true);
    expect(await check(payee.address)).to.equal(false);
    fs.writeFileSync(file, JSON.stringify([payee.address]));
    fs.utimesSync(file, new Date(), new Date(Date.now() + 5000)); // make sure the timestamp moves
    expect(await check(payee.address)).to.equal(true);
    fs.writeFileSync(file, JSON.stringify({ not: "an array" }));
    fs.utimesSync(file, new Date(), new Date(Date.now() + 10000));
    let threw = false;
    try {
      await check(payee.address);
    } catch (e) {
      threw = true;
    }
    expect(threw, "a malformed list must not read as an empty list").to.equal(true);
    // a failing list makes the relayer refuse
    const relay = make({ sanctions: check });
    expect(await code(relay.send({ to: escrow.target, data: await openData(order()) }, { userId: "u-payer" }))).to.equal("screening_unavailable");
  });

  it("terms that let the payer delay payment beyond the limit are refused", async () => {
    const relay = make({ limits: { maxPayerDays: 60 } });
    // 14-day review, 2 rejections, 14-day dispute: 14 x 3 + 14 = 56 days
    expect(payerDays({ reviewPeriod: 14 * DAY, rejects: 2 })).to.equal(56);
    await relay.send({ to: escrow.target, data: await openData(order()) }, { userId: "u-payer" });
    // 14-day review, 3 rejections: 70 days
    expect(payerDays({ reviewPeriod: 14 * DAY, rejects: 3 })).to.equal(70);
    expect(await code(relay.send({ to: escrow.target, data: await openData(order({ rejects: 3 })) }, { userId: "u-payer" }))).to.equal("terms_policy");
    // 30-day review, no rejections: 44 days
    await relay.send({ to: escrow.target, data: await openData(order({ reviewPeriod: 30 * DAY, rejects: 0 })) }, { userId: "u-payer" });
    expect(await escrow.dealCount()).to.equal(2n);
  });

  it("the SDK and the relayer compute the same number of days, and the contract really behaves that way", async () => {
    for (const [reviewDays, rejects] of [[14, 2], [7, 1], [30, 0], [1, 5]]) {
      const s = Yenrail.schedule({ reviewDays, rejects });
      expect(s.payerDaysMax).to.equal(payerDays({ reviewPeriod: reviewDays * DAY, rejects }));
      expect(Yenrail.schedule({ reviewPeriod: reviewDays * DAY, rejects }).payerDaysMax).to.equal(s.payerDaysMax);
    }
    // Drive the worst case on chain: the payer rejects and disputes at the last second, the payee redelivers at once.
    await token.connect(payer).approve(escrow.target, ethers.MaxUint256);
    await escrow.connect(payer).open(terms({ payee: payee.address, feeRecipient: platform.address, deliverWithin: 300 * DAY, reviewPeriod: 14 * DAY, revisionPeriod: DAY, rejects: 2 }));
    await escrow.connect(payee).accept(1);
    await escrow.connect(payee).markDelivered(1, ethers.id("v1"));
    const first = await time.latest();
    for (const v of ["v2", "v3"]) {
      await time.setNextBlockTimestamp(Number(await escrow.reviewEndsAt(1)) - 1);
      await escrow.connect(payer).reject(1);
      await escrow.connect(payee).markDelivered(1, ethers.id(v));
    }
    await time.setNextBlockTimestamp(Number(await escrow.reviewEndsAt(1)) - 1);
    await escrow.connect(payer).dispute(1);
    const end = Number(await escrow.reviewEndsAt(1));
    await time.setNextBlockTimestamp(end);
    await escrow.connect(outsider).releaseAfterReview(1);
    const waited = (end - first) / DAY;
    expect(waited).to.be.at.most(Yenrail.schedule({ reviewDays: 14, rejects: 2 }).payerDaysMax);
    expect(waited).to.be.greaterThan(55.9);
    expect(await token.balanceOf(payee.address)).to.be.greaterThan(0n);
  });
});
