// Checks added in the hardening pass of 2026-12-13.
const { expect } = require("chai");
const { ethers } = require("hardhat");
const { yen, deploy, terms } = require("./helpers.cjs");

describe("Contract: hardening", () => {
  let escrow, token, payer, payee, site, project, relayer;

  async function open(fee = yen(101)) {
    const t = terms({ payee: payee.address, feeRecipient: site.address, amount: yen(10000), fee });
    await token.connect(payer).approve(escrow.target, t.amount);
    await escrow.connect(payer).open(t);
    const id = await escrow.dealCount();
    await escrow.connect(payee).accept(id);
    return id;
  }

  beforeEach(async () => {
    [payer, payee, site, project, relayer] = await ethers.getSigners();
    ({ token, escrow } = await deploy(1000000, { recipient: project.address, fee: yen(1) }));
    await token.mint(payer.address, yen(1000000));
  });

  it("a transaction sent with too little gas reverts; it never turns a payout into a deferred one", async () => {
    const id = await open();
    const need = await escrow.connect(payer).release.estimateGas(id);
    let succeeded = 0;
    for (let gas = need; gas > need - 40000n; gas -= 600n) {
      let receipt = null;
      try {
        receipt = await (await escrow.connect(payer).release(id, { gasLimit: gas })).wait();
      } catch {
        continue; // reverted: nothing happened, the deal is still open
      }
      const deferred = receipt.logs.filter((l) => l.fragment && l.fragment.name === "PayoutDeferred");
      expect(deferred, `gas ${gas}`).to.have.length(0);
      succeeded++;
      break;
    }
    expect(succeeded).to.equal(1);
    expect(await escrow.payoutsOwed(payee.address)).to.equal(0n);
    expect(await token.balanceOf(payee.address)).to.equal(yen(10000) - yen(101));
  });

  it("with a token whose transfer costs a lot of gas, too little gas reverts instead of deferring the payout", async () => {
    await token.setGasCost((require("hardhat").__SOLIDITY_COVERAGE_RUNNING ? 400000 : 5000000) /* under coverage every step is traced: a smaller burn keeps it in memory */, ethers.ZeroAddress);
    const probe = await open();
    const need = await escrow.connect(payer).release.estimateGas(probe);
    let reverted = 0;
    for (let gas = need - 20000n; gas > need - 400000n; gas -= 40000n) {
      const id = await open();
      try {
        const r = await (await escrow.connect(payer).release(id, { gasLimit: gas })).wait();
        expect(r.logs.some((l) => l.fragment && l.fragment.name === "PayoutDeferred"), `gas ${gas}`).to.equal(false);
      } catch {
        reverted++;
        expect((await escrow.getDeal(id)).status).to.equal(2n); // still Funded
      }
    }
    expect(reverted).to.be.greaterThan(0);
    expect(await escrow.payoutsOwed(payee.address)).to.equal(0n);
    await token.setGasCost(0, ethers.ZeroAddress);
  });

  it("each step of gas below what a release needs either reverts or pays in full", async () => {
    // a fresh deal per gas limit, so every limit is tried against the same state
    const probe = await open();
    const need = await escrow.connect(payer).release.estimateGas(probe);
    for (let gas = need - 1000n; gas > need - 30000n; gas -= 1500n) {
      const id = await open();
      try {
        const r = await (await escrow.connect(payer).release(id, { gasLimit: gas })).wait();
        expect(r.logs.some((l) => l.fragment && l.fragment.name === "PayoutDeferred"), `gas ${gas}`).to.equal(false);
      } catch {
        expect((await escrow.getDeal(id)).status).to.equal(2n); // still Funded
      }
    }
    expect(await escrow.payoutsOwed(payee.address)).to.equal(0n);
    expect(await escrow.payoutsOwed(payer.address)).to.equal(0n);
  });

  it("refuses more than MAX_REJECTS rejections", async () => {
    expect(await escrow.MAX_REJECTS()).to.equal(10n);
    const t = terms({ payee: payee.address, feeRecipient: site.address, amount: yen(10000), fee: yen(101), rejects: 11 });
    await token.connect(payer).approve(escrow.target, t.amount);
    await expect(escrow.connect(payer).open(t)).to.be.revertedWithCustomError(escrow, "BadParams");
    await escrow.connect(payer).open({ ...t, rejects: 10 });
  });

  it("the project's part is at most projectFee on every way a deal can close, and the totals always add up", async () => {
    const start = await token.balanceOf(escrow.target);
    const ways = [
      async (id) => escrow.connect(payer).release(id),
      async (id) => escrow.connect(payee).refund(id),
      async (id) => { await escrow.connect(payer).proposeSplit(id, yen(1)); await escrow.connect(payee).acceptSplit(id, yen(1)); },
      async (id) => { await escrow.connect(payee).proposeSplit(id, yen(9999)); await escrow.connect(payer).acceptSplit(id, yen(9999)); },
    ];
    let projectBefore = 0n;
    for (const way of ways) {
      const id = await open();
      await way(id);
      const now = await escrow.feesOwed(project.address);
      expect(now - projectBefore).to.be.lte(yen(1));
      projectBefore = now;
    }
    const owed = (await escrow.feesOwed(project.address)) + (await escrow.feesOwed(site.address));
    expect(await token.balanceOf(escrow.target)).to.equal(start + owed);
  });
});
