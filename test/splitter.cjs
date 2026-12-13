// PaySplitter: one signature pays the shop and a fee in the same transaction. The contract keeps nothing.
const { expect } = require("chai");
const { ethers, network } = require("hardhat");
const { time } = require("@nomicfoundation/hardhat-network-helpers");
const { yen, AUTH, vrs } = require("./helpers.cjs");
const Yenrail = require("../sdk/yenrail.js");

describe("PaySplitter (one signature, the shop and a fee)", () => {
  let token, splitter, buyer, shop, project, sender, other;
  const ref = ethers.id("inv_1");
  const terms = (over = {}) => Object.assign({ token: token.target, payer: buyer.address, payee: shop.address, amount: yen(1200), ref, feeRecipient: project.address, fee: yen(1) }, over);
  /** The buyer's single signature for these terms. */
  async function sign(p, { validBefore, signer = buyer } = {}) {
    const vb = validBefore ?? (await time.latest()) + 1800;
    const domain = { name: "JPY Coin", version: "1", chainId: (await ethers.provider.getNetwork()).chainId, verifyingContract: token.target };
    const nonce = await splitter.nonceOf(p.payee, p.ref, p.feeRecipient, p.fee);
    const sig = await signer.signTypedData(domain, { ReceiveWithAuthorization: AUTH }, { from: p.payer, to: splitter.target, value: p.amount, validAfter: 0, validBefore: vb, nonce });
    return Object.assign({ validAfter: 0, validBefore: vb }, vrs(sig));
  }

  beforeEach(async () => {
    [buyer, shop, project, sender, other] = await ethers.getSigners();
    token = await (await ethers.getContractFactory("MockToken")).deploy();
    splitter = await (await ethers.getContractFactory("PaySplitter")).deploy();
    await token.mint(buyer.address, yen(100000));
  });

  it("pays the shop the amount less the fee, and the fee, in one transaction; keeps nothing", async () => {
    const p = terms();
    await expect(splitter.connect(sender).pay(p, await sign(p)))
      .to.emit(splitter, "Paid")
      .withArgs(ref, buyer.address, shop.address, token.target, yen(1200), project.address, yen(1));
    expect(await token.balanceOf(shop.address)).to.equal(yen(1199));
    expect(await token.balanceOf(project.address)).to.equal(yen(1));
    expect(await token.balanceOf(buyer.address)).to.equal(yen(100000 - 1200));
    expect(await token.balanceOf(splitter.target)).to.equal(0n);
  });

  it("whoever sends it cannot skip the fee by choosing the gas: too little gas reverts, it never pays the shop the fee", async () => {
    await token.setGasCost((require("hardhat").__SOLIDITY_COVERAGE_RUNNING ? 400000 : 3000000) /* under coverage every step is traced: a smaller burn keeps it in memory */, project.address); // a fee transfer that costs a lot of gas
    const p = terms();
    const a = await sign(p);
    const need = await splitter.connect(shop).pay.estimateGas(p, a);
    let reverted = 0;
    let done = false;
    for (let gas = need - 10000n; gas > need - 300000n && !done; gas -= 10000n) {
      try {
        await (await splitter.connect(shop).pay(p, a, { gasLimit: gas })).wait();
        done = true;
      } catch {
        reverted++;
      }
    }
    if (!done) await (await splitter.connect(shop).pay(p, a)).wait();
    expect(reverted).to.be.greaterThan(0);
    expect(await token.balanceOf(project.address)).to.equal(yen(1));
    expect(await token.balanceOf(shop.address)).to.equal(yen(1199));
  });

  it("with no fee the shop receives everything", async () => {
    const p = terms({ fee: 0n, feeRecipient: ethers.ZeroAddress });
    await splitter.connect(sender).pay(p, await sign(p));
    expect(await token.balanceOf(shop.address)).to.equal(yen(1200));
  });

  it("whoever submits the signature cannot change the payee, the fee, its recipient, the reference or the amount", async () => {
    const p = terms();
    const a = await sign(p);
    for (const over of [{ payee: other.address }, { fee: yen(600) }, { fee: 0n }, { feeRecipient: other.address }, { ref: ethers.id("inv_2") }, { amount: yen(1) + 1n }, { amount: yen(5000) }, { payer: other.address }]) {
      await expect(splitter.connect(other).pay(terms(over), a)).to.be.reverted;
    }
    expect(await token.balanceOf(buyer.address)).to.equal(yen(100000));
    await splitter.connect(sender).pay(p, a); // the honest terms still go through
  });

  it("a signature pays once", async () => {
    const p = terms();
    const a = await sign(p);
    await splitter.pay(p, a);
    await expect(splitter.pay(p, a)).to.be.revertedWith("EIP3009: authorization is used or canceled");
  });

  it("an expired signature and a signature by someone else are refused", async () => {
    const p = terms();
    await expect(splitter.pay(p, await sign(p, { validBefore: (await time.latest()) - 1 }))).to.be.revertedWith("EIP3009: authorization is expired");
    await expect(splitter.pay(p, await sign(p, { signer: other }))).to.be.revertedWith("EIP3009: invalid signature");
  });

  it("refuses terms that make no sense", async () => {
    const a = await sign(terms());
    for (const over of [{ payee: ethers.ZeroAddress }, { payee: splitter.target }, { amount: 0n }, { fee: yen(1200) }, { fee: yen(2000) }, { feeRecipient: ethers.ZeroAddress }]) {
      await expect(splitter.pay(terms(over), a)).to.be.revertedWithCustomError(splitter, "BadTerms");
    }
  });

  it("a frozen fee recipient does not stop the payment: the shop receives the full amount", async () => {
    await token.setBlocked(project.address, true);
    const p = terms();
    await expect(splitter.pay(p, await sign(p)))
      .to.emit(splitter, "Paid")
      .withArgs(ref, buyer.address, shop.address, token.target, yen(1200), project.address, 0n);
    expect(await token.balanceOf(shop.address)).to.equal(yen(1200));
    expect(await token.balanceOf(project.address)).to.equal(0n);
    expect(await token.balanceOf(splitter.target)).to.equal(0n);
  });

  it("a frozen shop or a paused token: the whole payment fails and the buyer keeps the money", async () => {
    const p = terms();
    await token.setBlocked(shop.address, true);
    await expect(splitter.pay(p, await sign(p))).to.be.reverted;
    await token.setBlocked(shop.address, false);
    await token.setPaused(true);
    await expect(splitter.pay(p, await sign(p))).to.be.reverted;
    expect(await token.balanceOf(buyer.address)).to.equal(yen(100000));
    expect(await token.balanceOf(splitter.target)).to.equal(0n);
  });

  it("a token that takes a cut on transfer is refused", async () => {
    await token.setBurnBps(100);
    const p = terms();
    await expect(splitter.pay(p, await sign(p))).to.be.revertedWithCustomError(splitter, "WrongAmountReceived");
  });

  describe("a hostile token", () => {
    let bad;
    const auth = { validAfter: 0, validBefore: 0, v: 27, r: ethers.ZeroHash, s: ethers.ZeroHash };
    beforeEach(async () => {
      bad = await (await ethers.getContractFactory("MockHostile3009")).deploy();
      await bad.mint(buyer.address, yen(10000));
    });

    it("cannot re-enter pay during a payout", async () => {
      const p = terms({ token: bad.target });
      await bad.setHook(splitter.target, splitter.interface.encodeFunctionData("pay", [p, auth]));
      await splitter.pay(p, auth);
      expect(await bad.hookCalls()).to.equal(1n);
      expect(await bad.hookSuccesses()).to.equal(0n);
      expect(await bad.balanceOf(shop.address)).to.equal(yen(1199));
      expect(await bad.balanceOf(splitter.target)).to.equal(0n);
      // the guard is released afterwards
      await splitter.pay(terms({ token: bad.target, ref: ethers.id("inv_2") }), auth);
    });

    it("a token whose transfer returns nothing still pays the shop and the fee", async () => {
      await bad.setNoReturn(true);
      const p = terms({ token: bad.target });
      await expect(splitter.pay(p, auth)).to.emit(splitter, "Paid").withArgs(ref, buyer.address, shop.address, bad.target, yen(1200), project.address, yen(1));
      expect(await bad.balanceOf(shop.address)).to.equal(yen(1199));
      expect(await bad.balanceOf(project.address)).to.equal(yen(1));
    });

    it("a fee transfer that returns false is treated as refused: the shop receives the full amount", async () => {
      await bad.setRefuseTo(project.address);
      const p = terms({ token: bad.target });
      await expect(splitter.pay(p, auth)).to.emit(splitter, "Paid").withArgs(ref, buyer.address, shop.address, bad.target, yen(1200), project.address, 0n);
      expect(await bad.balanceOf(shop.address)).to.equal(yen(1200));
    });
  });
  describe("verifySplit (the server's check, for a marketplace that names the payee and the fee per payment)", () => {
    const reader = () => Yenrail({ token: token.target, chainId: 31337, provider: network.provider, pollMs: 5 });
    const expectFor = (txHash, over = {}) => Object.assign({ txHash, splitter: splitter.target, orderId: "inv_1", payee: shop.address, amount: "1200", fee: "1", feeRecipient: project.address }, over);
    const send = async (p) => (await (await splitter.connect(sender).pay(p, await sign(p))).wait()).hash;

    it("accepts the honest payment and reports the payer and the fee paid", async () => {
      const h = await send(terms());
      const v = await reader().verifySplit(expectFor(h, { payer: buyer.address, confirmations: 1 }));
      expect(v.ok, v.problems.join()).to.equal(true);
      expect(v.payer.toLowerCase()).to.equal(buyer.address.toLowerCase());
      expect(v.feePaid).to.equal("1");
    });

    it("a payer who signed a smaller fee does not pass, though the payee, the amount and the fee recipient match", async () => {
      const h = await send(terms({ fee: 0n }));
      expect((await reader().verifySplit(expectFor(h))).problems).to.include("fee");
      const h2 = await send(terms({ fee: yen(1) - 1n, ref: ethers.id("inv_2") }));
      expect((await reader().verifySplit(expectFor(h2, { orderId: "inv_2" }))).problems).to.include("fee");
    });

    it("another order, payee, amount, payer or splitter does not pass", async () => {
      const h = await send(terms());
      expect((await reader().verifySplit(expectFor(h, { orderId: "inv_9" }))).problems).to.deep.equal(["no_paid_event"]);
      expect((await reader().verifySplit(expectFor(h, { payee: other.address }))).problems).to.include("payee");
      expect((await reader().verifySplit(expectFor(h, { amount: "1201" }))).problems).to.include("amount");
      expect((await reader().verifySplit(expectFor(h, { payer: other.address }))).problems).to.include("payer");
      expect((await reader().verifySplit(expectFor(h, { feeRecipient: other.address }))).problems).to.include("fee_recipient");
      const fake = await (await ethers.getContractFactory("PaySplitter")).deploy();
      expect((await reader().verifySplit(expectFor(h, { splitter: fake.target }))).problems).to.deep.equal(["no_paid_event"]);
      expect((await reader().verifySplit(expectFor("0x" + "ab".repeat(32)))).problems).to.deep.equal(["not_found"]);
      expect((await reader().verifySplit(expectFor("nope"))).problems).to.deep.equal(["bad_tx"]);
    });

    it("a refused fee passes only when the caller allows it", async () => {
      await token.setBlocked(project.address, true);
      const h = await send(terms());
      expect((await reader().verifySplit(expectFor(h))).problems).to.deep.equal(["fee"]);
      const v = await reader().verifySplit(expectFor(h, { allowRefusedFee: true }));
      expect(v.ok).to.equal(true);
      expect(v.feePaid).to.equal("0");
    });

    it("asks for more confirmations when the block is too new", async () => {
      const h = await send(terms());
      const v = await reader().verifySplit(expectFor(h, { confirmations: 5 }));
      expect(v.ok).to.equal(false);
      expect(v.pending).to.equal(true);
    });
  });
});
