const { expect } = require("chai");
const { ethers } = require("hardhat");
const { time } = require("@nomicfoundation/hardhat-network-helpers");
const { DAY, yen, deploy, terms } = require("./helpers.cjs");

const HASH = ethers.id("delivery-files");
const b32 = (s) => ethers.encodeBytes32String(s);

describe("Contract: direct calls", () => {
  let escrow, token, payer, payee, platform, stranger;
  const AMOUNT = yen(10000);
  const FEE = yen(500);

  async function open(over = {}) {
    const { accept = true, ...rest } = over;
    const t = terms({ payee: payee.address, feeRecipient: platform.address, amount: AMOUNT, fee: FEE, ...rest });
    await token.connect(payer).approve(escrow.target, t.amount);
    await escrow.connect(payer).open(t);
    const id = await escrow.dealCount();
    if (accept) await escrow.connect(payee).accept(id);
    return { id, t, deliverBy: Number((await escrow.getDeal(id)).deliverBy) };
  }
  const bal = (who) => token.balanceOf(who.address ?? who);

  beforeEach(async () => {
    [payer, payee, platform, stranger] = await ethers.getSigners();
    ({ token, escrow } = await deploy());
    await token.mint(payer.address, yen(1000000));
  });

  describe("The operator has no powers", () => {
    it("only the intended functions are callable (no owner, upgrade, pause, or arbiter)", async () => {
      const writable = escrow.interface.fragments
        .filter((f) => f.type === "function" && f.stateMutability !== "view" && f.stateMutability !== "pure")
        .map((f) => f.name)
        .sort();
      expect(writable).to.deep.equal(
        [
          "accept", "acceptSplit", "actBySig", "cancel", "dispute", "extendDeadline", "markDelivered", "open", "openWithAllowance", "openWithSignatures",
          "proposeSplit", "pushFees", "pushPayout", "reclaim", "refund", "reject", "release", "releaseAfterReview", "voidPayment",
        ].sort(),
      );
    });

    it("token and cap keep their deployment values (there is no setter)", async () => {
      expect(await escrow.token()).to.equal(token.target);
      expect(await escrow.maxAmount()).to.equal(yen(1000000));
      const names = escrow.interface.fragments.filter((f) => f.type === "function").map((f) => f.name);
      for (const bad of ["setToken", "setMaxAmount", "pause", "upgradeTo", "transferOwnership", "owner", "withdraw", "sweep", "rescue"]) {
        expect(names, bad).to.not.include(bad);
      }
    });

    it("neither the fee recipient nor an outsider can move a deal's funds", async () => {
      const { id } = await open({ accept: false });
      for (const who of [platform, stranger]) {
        const p = escrow.connect(who);
        await expect(p.release(id)).to.be.revertedWithCustomError(escrow, "NotPayer");
        await expect(p.cancel(id)).to.be.revertedWithCustomError(escrow, "NotPayer");
        await expect(p.reclaim(id)).to.be.revertedWithCustomError(escrow, "NotPayer");
        await expect(p.reject(id)).to.be.revertedWithCustomError(escrow, "NotPayer");
        await expect(p.extendDeadline(id, 2n ** 40n)).to.be.revertedWithCustomError(escrow, "NotPayer");
        await expect(p.dispute(id)).to.be.revertedWithCustomError(escrow, "NotPayer");
        await expect(p.refund(id)).to.be.revertedWithCustomError(escrow, "NotPayee");
        await expect(p.accept(id)).to.be.revertedWithCustomError(escrow, "NotPayee");
        await expect(p.markDelivered(id, HASH)).to.be.revertedWithCustomError(escrow, "NotPayee");
        await expect(p.proposeSplit(id, 0)).to.be.revertedWithCustomError(escrow, "NotParty");
        await expect(p.acceptSplit(id, 0)).to.be.revertedWithCustomError(escrow, "NotParty");
        await expect(p.releaseAfterReview(id)).to.be.revertedWithCustomError(escrow, "WrongStatus");
        await expect(p.pushFees(who.address)).to.be.revertedWithCustomError(escrow, "NothingToPush");
      }
      expect(await bal(escrow.target)).to.equal(AMOUNT);
    });
  });

  describe("Payee consent", () => {
    it("before the payee accepts, the payer can withdraw everything; after, they cannot", async () => {
      const before = await bal(payer);
      const a = await open({ accept: false });
      await escrow.connect(payer).cancel(a.id);
      expect(await bal(payer)).to.equal(before);
      expect(await escrow.feesOwed(platform.address)).to.equal(0);
      const b = await open();
      await expect(escrow.connect(payer).cancel(b.id)).to.be.revertedWithCustomError(escrow, "WrongStatus");
    });

    it("before the payee accepts, delivery, release, reclaim, split, extension and timed release all fail", async () => {
      const { id, deliverBy } = await open({ accept: false });
      await expect(escrow.connect(payee).markDelivered(id, HASH)).to.be.revertedWithCustomError(escrow, "WrongStatus");
      await expect(escrow.connect(payer).release(id)).to.be.revertedWithCustomError(escrow, "WrongStatus");
      await expect(escrow.connect(payer).proposeSplit(id, 0)).to.be.revertedWithCustomError(escrow, "WrongStatus");
      await expect(escrow.connect(payer).extendDeadline(id, deliverBy + DAY)).to.be.revertedWithCustomError(escrow, "WrongStatus");
      await expect(escrow.connect(stranger).releaseAfterReview(id)).to.be.revertedWithCustomError(escrow, "WrongStatus");
      await time.increaseTo(deliverBy + 1);
      await expect(escrow.connect(payer).reclaim(id)).to.be.revertedWithCustomError(escrow, "WrongStatus");
      await expect(escrow.connect(payee).accept(id)).to.be.revertedWithCustomError(escrow, "TooLate");
      await escrow.connect(payer).cancel(id);
    });

    it("the payee can decline instead of accepting (refund in full)", async () => {
      const before = await bal(payer);
      const { id } = await open({ accept: false });
      await escrow.connect(payee).refund(id);
      expect(await bal(payer)).to.equal(before);
    });
  });

  describe("Release", () => {
    it("deliver then release: the payee gets the price, the fee is credited; anyone can push the fee to its recipient", async () => {
      const { id } = await open();
      await escrow.connect(payee).markDelivered(id, HASH);
      expect((await escrow.getDeal(id)).deliveryHash).to.equal(HASH);
      await expect(escrow.connect(payer).release(id))
        .to.emit(escrow, "Closed")
        .withArgs(id, AMOUNT - FEE, 0, FEE, b32("released"), payer.address);
      expect(await bal(payee)).to.equal(AMOUNT - FEE);
      expect(await escrow.feesOwed(platform.address)).to.equal(FEE);
      await escrow.connect(stranger).pushFees(platform.address);
      expect(await bal(platform)).to.equal(FEE);
      expect(await bal(stranger)).to.equal(0);
      expect(await bal(escrow.target)).to.equal(0);
    });

    it("the payer can release before delivery is declared; the payee and outsiders cannot release", async () => {
      const a = await open();
      await expect(escrow.connect(payee).release(a.id)).to.be.revertedWithCustomError(escrow, "NotPayer");
      await expect(escrow.connect(stranger).release(a.id)).to.be.revertedWithCustomError(escrow, "NotPayer");
      await escrow.connect(payer).release(a.id);
      expect(await bal(payee)).to.equal(AMOUNT - FEE);
    });
  });

  describe("Review period", () => {
    it("nobody can release before the period ends; after it, anyone can (only to the payee)", async () => {
      const { id } = await open();
      await escrow.connect(payee).markDelivered(id, HASH);
      const end = Number(await escrow.reviewEndsAt(id));
      await time.increaseTo(end - 5);
      await expect(escrow.connect(stranger).releaseAfterReview(id)).to.be.revertedWithCustomError(escrow, "TooEarly");
      await time.increaseTo(end);
      await escrow.connect(stranger).releaseAfterReview(id);
      expect(await bal(payee)).to.equal(AMOUNT - FEE);
      expect(await bal(stranger)).to.equal(0);
    });

    it("a deal without delivery can never be released by time", async () => {
      const { id } = await open();
      await time.increase(100 * DAY);
      await expect(escrow.connect(payee).releaseAfterReview(id)).to.be.revertedWithCustomError(escrow, "WrongStatus");
    });
  });

  describe("Reclaim and extension", () => {
    it("no reclaim before the deadline; after it, with no delivery, everything returns (no fee)", async () => {
      const before = await bal(payer);
      const { id, deliverBy } = await open();
      await expect(escrow.connect(payer).reclaim(id)).to.be.revertedWithCustomError(escrow, "TooEarly");
      await time.increaseTo(deliverBy + 1);
      await escrow.connect(payer).reclaim(id);
      expect(await bal(payer)).to.equal(before);
      expect(await escrow.feesOwed(platform.address)).to.equal(0);
    });

    it("a delivered deal cannot be reclaimed; delivery cannot be declared after the deadline", async () => {
      const a = await open();
      await escrow.connect(payee).markDelivered(a.id, HASH);
      await time.increaseTo(a.deliverBy + 1);
      await expect(escrow.connect(payer).reclaim(a.id)).to.be.revertedWithCustomError(escrow, "WrongStatus");
      const b = await open();
      await time.increaseTo(b.deliverBy + 1);
      await expect(escrow.connect(payee).markDelivered(b.id, HASH)).to.be.revertedWithCustomError(escrow, "TooLate");
    });

    it("the payer can extend the deadline (only forward, with an upper bound), even after it passed, which makes delivery possible again", async () => {
      const { id, deliverBy } = await open();
      await expect(escrow.connect(payer).extendDeadline(id, deliverBy)).to.be.revertedWithCustomError(escrow, "BadParams");
      await expect(escrow.connect(payer).extendDeadline(id, deliverBy - 1)).to.be.revertedWithCustomError(escrow, "BadParams");
      await expect(escrow.connect(payer).extendDeadline(id, deliverBy + 400 * DAY)).to.be.revertedWithCustomError(escrow, "BadParams");
      await expect(escrow.connect(payee).extendDeadline(id, deliverBy + DAY)).to.be.revertedWithCustomError(escrow, "NotPayer");
      await time.increaseTo(deliverBy + 10);
      await escrow.connect(payer).extendDeadline(id, deliverBy + 3 * DAY);
      await expect(escrow.connect(payer).reclaim(id)).to.be.revertedWithCustomError(escrow, "TooEarly");
      await escrow.connect(payee).markDelivered(id, HASH);
    });

    it("the payee can refund in full on their own", async () => {
      const before = await bal(payer);
      const { id } = await open();
      await escrow.connect(payee).markDelivered(id, HASH);
      await escrow.connect(payee).refund(id);
      expect(await bal(payer)).to.equal(before);
      expect(await bal(payee)).to.equal(0);
    });
  });

  describe("Rejection and dispute", () => {
    it("the payer can reject as many times as agreed, and each rejection guarantees time for a revision", async () => {
      const { id, deliverBy } = await open({ rejects: 1 });
      await time.increaseTo(deliverBy - DAY);
      await escrow.connect(payee).markDelivered(id, HASH);
      await escrow.connect(payer).reject(id);
      const d = await escrow.getDeal(id);
      expect(d.rejectsLeft).to.equal(0);
      expect(d.deliverBy).to.be.greaterThan(deliverBy + 3 * DAY);
      await escrow.connect(payee).markDelivered(id, ethers.id("v2"));
      await expect(escrow.connect(payer).reject(id)).to.be.revertedWithCustomError(escrow, "NoRejectsLeft");
    });

    it("no rejection after the review period; the payee cannot reject", async () => {
      const { id } = await open();
      await escrow.connect(payee).markDelivered(id, HASH);
      await expect(escrow.connect(payee).reject(id)).to.be.revertedWithCustomError(escrow, "NotPayer");
      await time.increase(7 * DAY);
      await expect(escrow.connect(payer).reject(id)).to.be.revertedWithCustomError(escrow, "TooLate");
    });

    it("if nothing is delivered after a rejection, the payer can reclaim after the extended deadline", async () => {
      const before = await bal(payer);
      const { id } = await open();
      await escrow.connect(payee).markDelivered(id, HASH);
      await escrow.connect(payer).reject(id);
      await time.increaseTo((await escrow.getDeal(id)).deliverBy + 1n);
      await escrow.connect(payer).reclaim(id);
      expect(await bal(payer)).to.equal(before);
    });

    it("dispute: once, after all rejections are used; the review period grows by 14 days, then the payee is paid (it cannot hold funds forever)", async () => {
      const { id } = await open({ rejects: 1 });
      await escrow.connect(payee).markDelivered(id, HASH);
      await expect(escrow.connect(payer).dispute(id)).to.be.revertedWithCustomError(escrow, "DisputeUnavailable"); // rejections are still available
      await escrow.connect(payer).reject(id);
      await escrow.connect(payee).markDelivered(id, ethers.id("v2"));
      const end0 = Number(await escrow.reviewEndsAt(id));
      await expect(escrow.connect(payee).dispute(id)).to.be.revertedWithCustomError(escrow, "NotPayer");
      await escrow.connect(payer).dispute(id);
      expect(Number(await escrow.reviewEndsAt(id))).to.equal(end0 + 14 * DAY);
      await expect(escrow.connect(payer).dispute(id)).to.be.revertedWithCustomError(escrow, "DisputeUnavailable"); // there is no second dispute
      await time.increaseTo(end0 + 1);
      await expect(escrow.connect(stranger).releaseAfterReview(id)).to.be.revertedWithCustomError(escrow, "TooEarly");
      await time.increaseTo(end0 + 14 * DAY);
      await escrow.connect(stranger).releaseAfterReview(id);
      expect(await bal(payee)).to.equal(AMOUNT - FEE);
    });

    it("a dispute is only possible during the review period", async () => {
      const { id } = await open({ rejects: 0 });
      await escrow.connect(payee).markDelivered(id, HASH);
      await time.increase(7 * DAY);
      await expect(escrow.connect(payer).dispute(id)).to.be.revertedWithCustomError(escrow, "TooLate");
    });
  });

  describe("Time boundaries (one second apart)", () => {
    const at = (t) => time.setNextBlockTimestamp(t);

    it("delivery and acceptance pass exactly at the deadline and fail one second later; reclaim fails exactly at the deadline and passes one second later", async () => {
      const a = await open({ accept: false });
      await at(a.deliverBy);
      await escrow.connect(payee).accept(a.id);
      const b = await open({ accept: false });
      await at(b.deliverBy + 1);
      await expect(escrow.connect(payee).accept(b.id)).to.be.revertedWithCustomError(escrow, "TooLate");

      const c = await open();
      await at(c.deliverBy);
      await expect(escrow.connect(payer).reclaim(c.id)).to.be.revertedWithCustomError(escrow, "TooEarly");
      const d = await open();
      await at(d.deliverBy);
      await escrow.connect(payee).markDelivered(d.id, HASH);
      const e = await open();
      await at(e.deliverBy + 1);
      await expect(escrow.connect(payee).markDelivered(e.id, HASH)).to.be.revertedWithCustomError(escrow, "TooLate");
      await escrow.connect(payer).reclaim(e.id);
      await escrow.connect(payer).reclaim(c.id);
    });

    it("rejection and dispute pass until one second before the review deadline; from the deadline on, only release passes", async () => {
      const a = await open({ rejects: 1 });
      await escrow.connect(payee).markDelivered(a.id, HASH);
      let end = Number(await escrow.reviewEndsAt(a.id));
      await at(end - 1);
      await escrow.connect(payer).reject(a.id);
      await escrow.connect(payee).markDelivered(a.id, HASH);
      end = Number(await escrow.reviewEndsAt(a.id));
      await at(end - 1);
      await escrow.connect(payer).dispute(a.id);
      end = Number(await escrow.reviewEndsAt(a.id));
      await at(end - 1);
      await expect(escrow.connect(stranger).releaseAfterReview(a.id)).to.be.revertedWithCustomError(escrow, "TooEarly");
      await at(end);
      await escrow.connect(stranger).releaseAfterReview(a.id);

      const b = await open({ rejects: 1 });
      await escrow.connect(payee).markDelivered(b.id, HASH);
      await at(Number(await escrow.reviewEndsAt(b.id)));
      await expect(escrow.connect(payer).reject(b.id)).to.be.revertedWithCustomError(escrow, "TooLate");
      const c = await open({ rejects: 0 });
      await escrow.connect(payee).markDelivered(c.id, HASH);
      await at(Number(await escrow.reviewEndsAt(c.id)));
      await expect(escrow.connect(payer).dispute(c.id)).to.be.revertedWithCustomError(escrow, "TooLate");
    });

    it("the deadline can be extended to exactly 365 days from now", async () => {
      const { id } = await open();
      const now = await time.latest();
      await at(now + 10);
      await expect(escrow.connect(payer).extendDeadline(id, now + 10 + 365 * DAY + 1)).to.be.revertedWithCustomError(escrow, "BadParams");
      await at(now + 20);
      await escrow.connect(payer).extendDeadline(id, now + 20 + 365 * DAY);
    });
  });

  describe("Split by mutual agreement", () => {
    it("one side proposes, the other accepts the same amount, the deal splits; the fee is proportional to the payee's share", async () => {
      const before = await bal(payer);
      const { id } = await open();
      await escrow.connect(payee).markDelivered(id, HASH);
      await escrow.connect(payer).proposeSplit(id, yen(4000));
      await escrow.connect(payee).acceptSplit(id, yen(4000));
      const fee = (FEE * 4000n) / 10000n;
      expect(await bal(payee)).to.equal(yen(4000) - fee);
      expect(await bal(payer)).to.equal(before - yen(4000));
      expect(await escrow.feesOwed(platform.address)).to.equal(fee);
    });

    it("the proposer cannot accept; a different amount cannot be accepted; nothing can be accepted without a proposal", async () => {
      const { id } = await open();
      await expect(escrow.connect(payee).acceptSplit(id, 0)).to.be.revertedWithCustomError(escrow, "NoMatchingProposal");
      await escrow.connect(payer).proposeSplit(id, yen(4000));
      await expect(escrow.connect(payer).acceptSplit(id, yen(4000))).to.be.revertedWithCustomError(escrow, "NoMatchingProposal");
      await escrow.connect(payer).proposeSplit(id, yen(1000));
      await expect(escrow.connect(payee).acceptSplit(id, yen(4000))).to.be.revertedWithCustomError(escrow, "NoMatchingProposal");
      await expect(escrow.connect(payer).proposeSplit(id, AMOUNT + 1n)).to.be.revertedWithCustomError(escrow, "BadParams");
    });
  });

  describe("Double payment and books", () => {
    it("no action passes on a closed deal or a deal that does not exist", async () => {
      const { id } = await open();
      await escrow.connect(payee).markDelivered(id, HASH);
      await escrow.connect(payer).release(id);
      await time.increase(400 * DAY);
      for (const target of [id, 99n]) {
        for (const who of [payer, payee, stranger]) {
          const p = escrow.connect(who);
          for (const call of [
            () => p.accept(target), () => p.cancel(target), () => p.markDelivered(target, HASH), () => p.release(target), () => p.reject(target),
            () => p.reclaim(target), () => p.refund(target), () => p.proposeSplit(target, 0), () => p.acceptSplit(target, 0),
            () => p.extendDeadline(target, 2n ** 40n), () => p.dispute(target), () => p.releaseAfterReview(target),
          ]) {
            await expect(call()).to.be.revertedWithCustomError(escrow, "WrongStatus");
          }
        }
      }
    });

    it("contract balance = open deals + fees owed (with deals interleaved)", async () => {
      const a = await open({ amount: yen(3000), fee: yen(150) });
      const b = await open({ amount: yen(50000), fee: yen(2500) });
      const c = await open({ amount: yen(777), fee: 0n, feeRecipient: ethers.ZeroAddress });
      const d = await open({ amount: yen(12345), fee: yen(617) });
      await escrow.connect(payee).markDelivered(a.id, HASH);
      await escrow.connect(payer).release(a.id);
      await escrow.connect(payee).refund(b.id);
      await escrow.connect(payer).proposeSplit(d.id, yen(1000));
      await escrow.connect(payee).acceptSplit(d.id, yen(1000));
      const feeD = (yen(617) * yen(1000)) / yen(12345);
      const owed = await escrow.feesOwed(platform.address);
      expect(owed).to.equal(yen(150) + feeD);
      expect(await bal(escrow.target)).to.equal(yen(777) + owed);
      await escrow.connect(stranger).pushFees(platform.address);
      expect(await bal(escrow.target)).to.equal(yen(777));
      await expect(escrow.connect(platform).pushFees(platform.address)).to.be.revertedWithCustomError(escrow, "NothingToPush");
    });
  });

  describe("Issuer freeze, pause, and unusual tokens", () => {
    it("a frozen fee recipient does not stop the payee's release", async () => {
      const { id } = await open();
      await token.setBlocked(platform.address, true);
      await escrow.connect(payer).release(id);
      expect(await bal(payee)).to.equal(AMOUNT - FEE);
    });

    it("a frozen payee can still refund the payer", async () => {
      const before = await bal(payer);
      const { id } = await open();
      await token.setBlocked(payee.address, true);
      await escrow.connect(payee).refund(id);
      expect(await bal(payer)).to.equal(before);
    });

    it("a release to a frozen payee does not revert: it is recorded, and once unfrozen anyone can push it to the payee (the destination cannot change)", async () => {
      const { id } = await open();
      await token.setBlocked(payee.address, true);
      await expect(escrow.connect(payer).release(id)).to.emit(escrow, "PayoutDeferred").withArgs(id, payee.address, AMOUNT - FEE);
      expect((await escrow.getDeal(id)).status).to.equal(4n);
      expect(await escrow.payoutsOwed(payee.address)).to.equal(AMOUNT - FEE);
      expect(await bal(escrow)).to.equal(AMOUNT);
      await expect(escrow.connect(stranger).pushPayout(payee.address)).to.be.reverted; // still frozen
      await expect(escrow.connect(stranger).pushPayout(stranger.address)).to.be.revertedWithCustomError(escrow, "NothingToPush");
      await token.setBlocked(payee.address, false);
      const strangerBefore = await bal(stranger);
      await expect(escrow.connect(stranger).pushPayout(payee.address)).to.emit(escrow, "PayoutPushed").withArgs(payee.address, AMOUNT - FEE, stranger.address);
      expect(await bal(payee)).to.equal(AMOUNT - FEE);
      expect(await bal(stranger)).to.equal(strangerBefore);
      expect(await escrow.payoutsOwed(payee.address)).to.equal(0n);
      await expect(escrow.connect(stranger).pushPayout(payee.address)).to.be.revertedWithCustomError(escrow, "NothingToPush");
    });

    it("split with a frozen payer: the payee's share arrives at once (one party's freeze does not block the other)", async () => {
      const before = await bal(payer);
      const { id } = await open();
      await escrow.connect(payee).proposeSplit(id, AMOUNT / 2n);
      await token.setBlocked(payer.address, true);
      await escrow.connect(payer).acceptSplit(id, AMOUNT / 2n);
      const fee = FEE / 2n;
      expect(await bal(payee)).to.equal(AMOUNT / 2n - fee);
      expect(await escrow.payoutsOwed(payer.address)).to.equal(AMOUNT / 2n);
      expect(await escrow.payoutsOwed(payee.address)).to.equal(0n);
      await token.setBlocked(payer.address, false);
      await escrow.connect(payee).pushPayout(payer.address);
      expect(await bal(payer)).to.equal(before - AMOUNT / 2n);
      await escrow.pushFees(platform.address);
      expect(await bal(escrow)).to.equal(0n);
    });

    it("while the token is paused deals still settle and payouts are recorded; after the pause they can be pushed (nothing is lost)", async () => {
      const { id } = await open();
      await escrow.connect(payee).markDelivered(id, HASH);
      await token.setPaused(true);
      await time.increase(30 * DAY);
      await escrow.connect(stranger).releaseAfterReview(id); // settles even while paused; the payout goes to the ledger
      expect((await escrow.getDeal(id)).status).to.equal(4n);
      expect(await bal(payee)).to.equal(0n);
      expect(await escrow.payoutsOwed(payee.address)).to.equal(AMOUNT - FEE);
      await expect(escrow.pushPayout(payee.address)).to.be.reverted;
      await token.setPaused(false);
      await escrow.connect(stranger).pushPayout(payee.address);
      expect(await bal(payee)).to.equal(AMOUNT - FEE);
    });

    it("a fee-on-transfer token cannot be escrowed", async () => {
      await token.setBurnBps(100);
      const t = terms({ payee: payee.address, feeRecipient: platform.address });
      await token.connect(payer).approve(escrow.target, t.amount);
      await expect(escrow.connect(payer).open(t)).to.be.revertedWithCustomError(escrow, "UnsupportedToken");
    });
  });

  describe("Checks when opening", () => {
    it("invalid terms cannot open a deal", async () => {
      await token.connect(payer).approve(escrow.target, yen(100000000));
      const bad = (over) =>
        expect(escrow.connect(payer).open(terms({ payee: payee.address, feeRecipient: platform.address, ...over }))).to.be.revertedWithCustomError(escrow, "BadParams");
      await bad({ payee: ethers.ZeroAddress });
      await bad({ payee: payer.address }); // payee is the payer
      await bad({ payee: escrow.target }); // payee is the contract (would be lost in its balance)
      await bad({ feeRecipient: escrow.target });
      await bad({ amount: 0n });
      await bad({ amount: yen(1000001) }); // over the cap
      await bad({ fee: yen(10001) }); // fee larger than the amount
      await bad({ feeRecipient: ethers.ZeroAddress }); // fee without a recipient
      await bad({ deliverWithin: 0 });
      await bad({ deliverWithin: 366 * DAY });
      await bad({ reviewPeriod: 3600 });
      await bad({ reviewPeriod: 31 * DAY });
      await bad({ revisionPeriod: 61 * DAY });
    });

    it("deployment also rejects a zero token and a zero cap", async () => {
      const F = await ethers.getContractFactory("ServiceEscrow");
      await expect(F.deploy(ethers.ZeroAddress, 1, ethers.ZeroAddress, 0)).to.be.revertedWithCustomError(escrow, "BadParams");
      await expect(F.deploy(token.target, 0, ethers.ZeroAddress, 0)).to.be.revertedWithCustomError(escrow, "BadParams");
    });
  });
});
