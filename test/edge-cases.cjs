// Edge cases found by reading the branch-coverage report.
const { expect } = require("chai");
const { ethers } = require("hardhat");
const { time } = require("@nomicfoundation/hardhat-network-helpers");
const { DAY, Status, deploy, terms, signOpen, signAllowanceOpen, yen } = require("./helpers.cjs");

describe("Edge cases", () => {
  it("a token that returns nothing from transfer (USDT style) works end to end, including a split", async () => {
    const [payer, payee, platform, relayer] = await ethers.getSigners();
    const usd = (n) => ethers.parseUnits(String(n), 6);
    const token = await (await ethers.getContractFactory("MockNoReturnToken")).deploy();
    const escrow = await (await ethers.getContractFactory("ServiceEscrow")).deploy(token.target, usd(10000), ethers.ZeroAddress, 0);
    await token.mint(payer.address, usd(1000));
    await token.connect(payer).approve(escrow.target, ethers.MaxUint256);

    // direct path
    await escrow.connect(payer).open(terms({ payee: payee.address, feeRecipient: platform.address, amount: usd(100), fee: usd(5) }));
    await escrow.connect(payee).accept(1);
    await escrow.connect(payee).markDelivered(1, ethers.id("x"));
    await escrow.connect(payer).release(1);
    expect(await token.balanceOf(payee.address)).to.equal(usd(95));
    expect(await escrow.payoutsOwed(payee.address)).to.equal(0n); // paid, not deferred

    // signed path (allowance), settled by a split
    const args = await signAllowanceOpen({ escrow, token, payer, payee, t: terms({ payee: payee.address, feeRecipient: platform.address, amount: usd(200), fee: usd(10) }) });
    await escrow.connect(relayer).openWithAllowance(...args);
    await escrow.connect(payee).proposeSplit(2, usd(50));
    await escrow.connect(payer).acceptSplit(2, usd(50));
    expect(await token.balanceOf(payee.address)).to.equal(usd(95) + usd(50) - usd(2.5));
    expect(await token.balanceOf(payer.address)).to.equal(usd(1000) - usd(100) - usd(50));
    await escrow.pushFees(platform.address);
    expect(await token.balanceOf(platform.address)).to.equal(usd(7.5));
    expect(await token.balanceOf(escrow.target)).to.equal(0n);
  });

  it("a fee-on-transfer token is refused on the EIP-3009 path too", async () => {
    const [payer, payee, platform, relayer] = await ethers.getSigners();
    const { token, escrow } = await deploy();
    await token.mint(payer.address, yen(100000));
    await token.setBurnBps(100);
    const o = await signOpen({ escrow, token, payer, payee, t: terms({ payee: payee.address, feeRecipient: platform.address }) });
    await expect(escrow.connect(relayer).openWithSignatures(o.payer, o.t, o.offerDeadline, o.offerSig, o.validAfter, o.validBefore, o.authSig)).to.be.revertedWithCustomError(escrow, "UnsupportedToken");
    expect(await token.balanceOf(escrow.target)).to.equal(0n);
  });

  it("reviewEndsAt is 0 before delivery and delivery time + review period after", async () => {
    const [payer, payee, platform] = await ethers.getSigners();
    const { token, escrow } = await deploy();
    await token.mint(payer.address, yen(100000));
    await token.connect(payer).approve(escrow.target, ethers.MaxUint256);
    await escrow.connect(payer).open(terms({ payee: payee.address, feeRecipient: platform.address, reviewPeriod: 7 * DAY }));
    expect(await escrow.reviewEndsAt(1)).to.equal(0n);
    expect(await escrow.reviewEndsAt(999)).to.equal(0n);
    await escrow.connect(payee).accept(1);
    await escrow.connect(payee).markDelivered(1, ethers.id("x"));
    expect(await escrow.reviewEndsAt(1)).to.equal(BigInt(await time.latest()) + BigInt(7 * DAY));
  });

  it("the zero address cannot be made a payer by signature", async () => {
    const [payer, payee, platform, relayer] = await ethers.getSigners();
    const token = await (await ethers.getContractFactory("MockPlainToken")).deploy();
    const escrow = await (await ethers.getContractFactory("ServiceEscrow")).deploy(token.target, ethers.parseUnits("10000", 6), ethers.ZeroAddress, 0);
    const args = await signAllowanceOpen({ escrow, token, payer, payee, t: terms({ payee: payee.address, feeRecipient: platform.address, amount: 100n, fee: 0n }) });
    args[0] = ethers.ZeroAddress;
    await expect(escrow.connect(relayer).openWithAllowance(...args)).to.be.reverted;
  });

  it("a hostile token cannot re-enter any state-changing function, one by one", async () => {
    const [payer, payee, platform, relayer] = await ethers.getSigners();
    const amt = ethers.parseUnits("100", 18);
    const token = await (await ethers.getContractFactory("MockReentrantToken")).deploy();
    const escrow = await (await ethers.getContractFactory("ServiceEscrow")).deploy(token.target, ethers.parseUnits("1000000", 18), ethers.ZeroAddress, 0);
    await token.mint(payer.address, amt * 100n);
    await token.connect(payer).approve(escrow.target, ethers.MaxUint256);
    const t = () => terms({ payee: payee.address, feeRecipient: platform.address, amount: amt, fee: amt / 20n });
    const delivered = async () => {
      await escrow.connect(payer).open(t());
      const id = await escrow.dealCount();
      await escrow.connect(payee).accept(id);
      await escrow.connect(payee).markDelivered(id, ethers.id("x"));
      return id;
    };
    const victim = await delivered(); // an open deal the token will try to touch
    const zero = "0x" + "00".repeat(65);
    const I = escrow.interface;
    const calls = [
      I.encodeFunctionData("accept", [victim]),
      I.encodeFunctionData("cancel", [victim]),
      I.encodeFunctionData("markDelivered", [victim, ethers.ZeroHash]),
      I.encodeFunctionData("release", [victim]),
      I.encodeFunctionData("reject", [victim]),
      I.encodeFunctionData("reclaim", [victim]),
      I.encodeFunctionData("refund", [victim]),
      I.encodeFunctionData("proposeSplit", [victim, 1n]),
      I.encodeFunctionData("acceptSplit", [victim, 1n]),
      I.encodeFunctionData("extendDeadline", [victim, 2n ** 40n]),
      I.encodeFunctionData("dispute", [victim]),
      I.encodeFunctionData("actBySig", [victim, 3, 0, payer.address, 0, 2n ** 40n, zero]),
      I.encodeFunctionData("openWithAllowance", [payer.address, t(), 2n ** 40n, zero, 2n ** 40n, zero]),
      I.encodeFunctionData("openWithSignatures", [payer.address, t(), 2n ** 40n, zero, 0, 2n ** 40n, { v: 27, r: ethers.ZeroHash, s: ethers.ZeroHash }]),
    ];
    for (const data of calls) {
      const id = await delivered();
      await token.setHook(escrow.target, data, false);
      const before = await token.hookCalls();
      await escrow.connect(payer).release(id);
      expect(await token.hookCalls()).to.equal(before + 1n);
    }
    expect(await token.hookSuccesses(), "a reentrant call got in").to.equal(0n);
    expect((await escrow.getDeal(victim)).status).to.equal(Status.Delivered);
    void relayer;
  });
});
