// The project's fee (fixed at deployment): owed on every funded deal however it closes, like a card processor's fee
// that is not returned with a refund. The payee's part of the deal's fee pays it first; what that does not cover
// comes out of what returns to the payer. No one can change it after deployment.
const { expect } = require("chai");
const { ethers } = require("hardhat");
const { yen, deploy, terms } = require("./helpers.cjs");

describe("Contract: the project fee", () => {
  let escrow, token, payer, payee, site, project, stranger;
  const owedTo = (a) => escrow.feesOwed(a.address);

  async function open(fee, amount = yen(10000), feeRecipient = site.address) {
    const t = terms({ payee: payee.address, feeRecipient, amount, fee });
    await token.connect(payer).approve(escrow.target, t.amount);
    await escrow.connect(payer).open(t);
    const id = await escrow.dealCount();
    await escrow.connect(payee).accept(id);
    return id;
  }

  beforeEach(async () => {
    [payer, payee, site, project, stranger] = await ethers.getSigners();
    ({ token, escrow } = await deploy(1000000, { recipient: project.address, fee: yen(1) }));
    await token.mint(payer.address, yen(1000000));
  });

  it("is fixed at deployment and readable", async () => {
    expect(await escrow.projectRecipient()).to.equal(project.address);
    expect(await escrow.projectFee()).to.equal(yen(1));
  });

  it("takes 1 out of the site's fee on a release; the payee gets the same as without it", async () => {
    const id = await open(yen(101)); // the site's 1% + the project's 1
    await escrow.connect(payer).release(id);
    expect(await owedTo(project)).to.equal(yen(1));
    expect(await owedTo(site)).to.equal(yen(100));
    expect(await token.balanceOf(payee.address)).to.equal(yen(10000) - yen(101));
    await escrow.connect(stranger).pushFees(project.address);
    expect(await token.balanceOf(project.address)).to.equal(yen(1));
  });

  it("keeps the project's 1 on every way a deal returns to the payer: refund, cancellation, missed deadline", async () => {
    const start = await token.balanceOf(payer.address);
    // the payee refunds in full
    const a = await open(yen(101));
    await escrow.connect(payee).refund(a);
    expect(await owedTo(project)).to.equal(yen(1));
    expect(await token.balanceOf(payer.address)).to.equal(start - yen(1));
    // the payer cancels before the payee agreed
    const t = terms({ payee: payee.address, feeRecipient: site.address, amount: yen(10000), fee: yen(101) });
    await token.connect(payer).approve(escrow.target, t.amount);
    await escrow.connect(payer).open(t);
    await escrow.connect(payer).cancel(await escrow.dealCount());
    expect(await owedTo(project)).to.equal(yen(2));
    expect(await token.balanceOf(payer.address)).to.equal(start - yen(2));
    // the payee misses the deadline and the payer takes the money back
    const c = await open(yen(101));
    await ethers.provider.send("evm_increaseTime", [15 * 86400]);
    await ethers.provider.send("evm_mine", []);
    await escrow.connect(payer).reclaim(c);
    expect(await owedTo(project)).to.equal(yen(3));
    expect(await token.balanceOf(payer.address)).to.equal(start - yen(3));
    // the site's own fee is still proportional: nothing on a full return, and the payee was paid nothing
    expect(await owedTo(site)).to.equal(0n);
    expect(await token.balanceOf(payee.address)).to.equal(0n);
    expect(await token.balanceOf(escrow.target)).to.equal(yen(3));
  });

  it("on a split the payee's part of the fee pays the project first, and the payer covers only what is missing", async () => {
    // half each: the deal's fee on the payee's half is 50.5, which covers the project's 1. The payer's half is whole
    const b = await open(yen(101));
    const before = await token.balanceOf(payer.address);
    await escrow.connect(payer).proposeSplit(b, yen(5000));
    await escrow.connect(payee).acceptSplit(b, yen(5000));
    expect(await owedTo(project)).to.equal(yen(1));
    expect(await owedTo(site)).to.equal(yen(101) / 2n - yen(1));
    expect(await token.balanceOf(payee.address)).to.equal(yen(5000) - yen(101) / 2n);
    expect(await token.balanceOf(payer.address)).to.equal(before + yen(5000));
    // 50 of 10,000 to the payee: the fee on it is 0.505, so 0.495 of the project's 1 comes out of the payer's 9,950
    const c = await open(yen(101));
    const before2 = await token.balanceOf(payer.address);
    const payeeBefore = await token.balanceOf(payee.address);
    await escrow.connect(payer).proposeSplit(c, yen(50));
    await escrow.connect(payee).acceptSplit(c, yen(50));
    const part = (yen(101) * yen(50)) / yen(10000);
    expect(await owedTo(project)).to.equal(yen(2));
    expect(await owedTo(site)).to.equal(yen(101) / 2n - yen(1)); // nothing more for the site
    expect((await token.balanceOf(payee.address)) - payeeBefore).to.equal(yen(50) - part);
    expect((await token.balanceOf(payer.address)) - before2).to.equal(yen(9950) - (yen(1) - part));
  });

  it("never asks for more than the deal holds, down to the smallest deal and the last unit", async () => {
    // a deal of exactly the project fee, returned in full: the payer gets nothing back, and nothing reverts
    const a = await open(yen(1), yen(1), ethers.ZeroAddress);
    const before = await token.balanceOf(payer.address);
    await escrow.connect(payee).refund(a);
    expect(await token.balanceOf(payer.address)).to.equal(before);
    expect(await owedTo(project)).to.equal(yen(1));
    // all but one unit to the payee: rounding leaves the project one unit short, which is exactly the payer's unit
    const b = await open(yen(1), yen(1), ethers.ZeroAddress);
    await escrow.connect(payer).proposeSplit(b, yen(1) - 1n);
    await escrow.connect(payee).acceptSplit(b, yen(1) - 1n);
    expect(await owedTo(project)).to.equal(yen(2));
    expect(await token.balanceOf(payer.address)).to.equal(before - yen(1));
    expect(await token.balanceOf(escrow.target)).to.equal(yen(2));
  });

  it("allows a deal whose whole fee is the project's (the site takes nothing) with no fee recipient", async () => {
    const id = await open(yen(1), yen(10000), ethers.ZeroAddress);
    await escrow.connect(payer).release(id);
    expect(await owedTo(project)).to.equal(yen(1));
    expect(await token.balanceOf(payee.address)).to.equal(yen(9999));
  });

  it("refuses a deal whose fee is below the project fee, and a deployment with half a project fee", async () => {
    const t = terms({ payee: payee.address, feeRecipient: site.address, amount: yen(10000), fee: 0n });
    await token.connect(payer).approve(escrow.target, t.amount);
    await expect(escrow.connect(payer).open(t)).to.be.revertedWithCustomError(escrow, "BadParams");
    const F = await ethers.getContractFactory("ServiceEscrow");
    await expect(F.deploy(token.target, yen(1000), ethers.ZeroAddress, yen(1))).to.be.revertedWithCustomError(escrow, "BadParams");
    await expect(F.deploy(token.target, yen(1000), project.address, 0)).to.be.revertedWithCustomError(escrow, "BadParams");
  });
});
