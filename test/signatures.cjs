const { expect } = require("chai");
const { ethers } = require("hardhat");
const { time } = require("@nomicfoundation/hardhat-network-helpers");
const { DAY, yen, Act, Status, OFFER_TYPES, ACTION_TYPES, AUTH, vrs, deploy, domains, terms, signOpen, openBySig, signAct } = require("./helpers.cjs");

const HASH = ethers.id("delivery-files");

describe("Contract: signed and relayed calls", () => {
  let escrow, token, payer, payee, platform, relayer, attacker, ctx;
  const send = (o, who = relayer, e = escrow) => e.connect(who).openWithSignatures(o.payer, o.t, o.offerDeadline, o.offerSig, o.validAfter, o.validBefore, o.authSig);
  const mk = (over = {}) => terms({ payee: payee.address, feeRecipient: platform.address, ...over });
  const bal = (who) => token.balanceOf(who.address ?? who);

  beforeEach(async () => {
    [payer, payee, platform, relayer, attacker] = await ethers.getSigners();
    ({ token, escrow } = await deploy());
    await token.mint(payer.address, yen(100000));
    ctx = { escrow, token, payer, payee };
  });

  describe("Opening", () => {
    it("the payer pays with one signature: no approval, no gas; the deal starts as funded", async () => {
      const gas0 = await ethers.provider.getBalance(payer.address);
      const { id } = await openBySig({ ...ctx, t: mk() }, relayer);
      const d = await escrow.getDeal(id);
      expect(d.status).to.equal(Status.Funded);
      expect(d.payer).to.equal(payer.address);
      expect(await bal(escrow.target)).to.equal(yen(10000));
      expect(await token.allowance(payer.address, escrow.target)).to.equal(0);
      expect(await ethers.provider.getBalance(payer.address)).to.equal(gas0); // the payer paid no gas
      expect(await bal(relayer)).to.equal(0);
    });

    it("a relayer changing any single term makes it fail (payee, amount, fee, deadlines, rejections, order, payer, offer deadline)", async () => {
      const o = await signOpen({ ...ctx, t: mk() });
      const changes = [
        { payee: attacker.address }, { amount: o.t.amount - 1n }, { amount: o.t.amount + 1n }, { feeRecipient: attacker.address },
        { fee: o.t.fee + 1n }, { fee: 0n }, { deliverWithin: o.t.deliverWithin + 1 }, { reviewPeriod: o.t.reviewPeriod - 1 },
        { revisionPeriod: 0 }, { rejects: 0 }, { ref: ethers.id("other-order") },
      ];
      for (const c of changes) {
        await expect(send({ ...o, t: { ...o.t, ...c } }), JSON.stringify(Object.keys(c))).to.be.reverted;
      }
      await expect(send({ ...o, payer: attacker.address })).to.be.reverted;
      await expect(send({ ...o, offerDeadline: o.offerDeadline + 1 })).to.be.reverted;
      expect(await bal(escrow.target)).to.equal(0);
      await send(o); // untouched, it passes
    });

    it("an attacker who makes an offer to themselves cannot use the payer's authorization (it is bound to the terms)", async () => {
      const o = await signOpen({ ...ctx, t: mk() });
      const evil = await signOpen({ escrow, token, payer, payee: attacker, t: mk({ payee: attacker.address, feeRecipient: attacker.address }) });
      // the attacker's offer (validly signed) combined with the authorization the payer signed for other terms
      await expect(send({ ...evil, authSig: o.authSig, validBefore: o.validBefore })).to.be.revertedWith("EIP3009: invalid signature");
      expect(await bal(attacker)).to.equal(0);
      expect(await bal(payer)).to.equal(yen(100000));
    });

    it("the same signatures cannot open twice, nor on another contract", async () => {
      const o = await signOpen({ ...ctx, t: mk() });
      await send(o);
      await expect(send(o)).to.be.revertedWithCustomError(escrow, "AlreadyUsed");
      const other = await (await ethers.getContractFactory("ServiceEscrow")).deploy(token.target, yen(1000000), ethers.ZeroAddress, 0);
      await expect(send(o, relayer, other)).to.be.reverted;
      expect(await bal(other.target)).to.equal(0);
    });

    it("if someone else submits the same signatures first, the same deal opens (no front-running gain)", async () => {
      const o = await signOpen({ ...ctx, t: mk() });
      await send(o, attacker);
      const d = await escrow.getDeal(1);
      expect([d.payer, d.payee]).to.deep.equal([payer.address, payee.address]);
      expect(await bal(attacker)).to.equal(0);
      await expect(send(o, relayer)).to.be.revertedWithCustomError(escrow, "AlreadyUsed");
    });

    it("the payer's authorization cannot be used directly on the token", async () => {
      const o = await signOpen({ ...ctx, t: mk() });
      const args = [payer.address, escrow.target, o.t.amount, o.validAfter, o.validBefore, o.digest, o.authSig.v, o.authSig.r, o.authSig.s];
      await expect(token.connect(attacker).receiveWithAuthorization(...args)).to.be.revertedWith("EIP3009: caller must be the payee");
      await expect(token.connect(attacker).transferWithAuthorization(...args)).to.be.revertedWith("EIP3009: invalid signature");
    });

    it("deadlines: an expired offer, an expired authorization, and a not-yet-valid authorization all fail", async () => {
      const now = await time.latest();
      const a = await signOpen({ ...ctx, t: mk(), offerDeadline: now + 100 });
      await time.increaseTo(now + 101);
      await expect(send(a)).to.be.revertedWithCustomError(escrow, "Expired");
      const b = await signOpen({ ...ctx, t: mk(), validBefore: (await time.latest()) + 100 });
      await time.increase(101);
      await expect(send(b)).to.be.revertedWith("EIP3009: authorization is expired");
      const c = await signOpen({ ...ctx, t: mk(), validAfter: (await time.latest()) + 1000 });
      await expect(send(c)).to.be.revertedWith("EIP3009: authorization is not yet valid");
    });

    it("deadline boundary: an offer passes exactly at its deadline, and so does a signed action", async () => {
      const now = await time.latest();
      const o = await signOpen({ ...ctx, t: mk(), offerDeadline: now + 50 });
      await time.setNextBlockTimestamp(now + 50);
      await send(o);
      const id = await escrow.dealCount();
      const a = await signAct({ escrow, token, signer: payer, id, act: Act.ProposeSplit, arg: 1n, deadline: now + 80 });
      await time.setNextBlockTimestamp(now + 80);
      await escrow.connect(relayer).actBySig(...a);
      const b = await signAct({ escrow, token, signer: payer, id, act: Act.ProposeSplit, arg: 2n, deadline: now + 90 });
      await time.setNextBlockTimestamp(now + 91);
      await expect(escrow.connect(relayer).actBySig(...b)).to.be.revertedWithCustomError(escrow, "Expired");
    });

    it("reserved payment: it does not open while the balance is short, then opens with the same signatures; the payer can cancel first", async () => {
      const poor = attacker; // a payer with no balance
      const o = await signOpen({ escrow, token, payer: poor, payee, t: mk() });
      await expect(send(o)).to.be.reverted;
      await token.mint(poor.address, yen(10000));
      await send(o);
      expect((await escrow.getDeal(1)).status).to.equal(Status.Funded);

      // cancel: once the payer invalidates the authorization, it can no longer open
      const p = await signOpen({ ...ctx, t: mk() });
      const d = await domains(escrow, token);
      const c = vrs(await payer.signTypedData(d.token, { CancelAuthorization: [{ name: "authorizer", type: "address" }, { name: "nonce", type: "bytes32" }] }, { authorizer: payer.address, nonce: p.digest }));
      await token.connect(relayer).cancelAuthorization(payer.address, p.digest, c.v, c.r, c.s);
      await expect(send(p)).to.be.revertedWith("EIP3009: authorization is used or canceled");
    });

    it("an offer signed by someone else, for another contract, or with a garbage signature fails", async () => {
      const t = mk();
      const good = await signOpen({ ...ctx, t });
      const d = await domains(escrow, token);
      const byAttacker = await attacker.signTypedData(d.escrow, OFFER_TYPES, { payer: payer.address, terms: t, offerDeadline: good.offerDeadline });
      await expect(send({ ...good, offerSig: byAttacker })).to.be.revertedWithCustomError(escrow, "BadSignature");
      const wrongDomain = await payee.signTypedData({ ...d.escrow, verifyingContract: attacker.address }, OFFER_TYPES, { payer: payer.address, terms: t, offerDeadline: good.offerDeadline });
      await expect(send({ ...good, offerSig: wrongDomain })).to.be.revertedWithCustomError(escrow, "BadSignature");
      await expect(send({ ...good, offerSig: "0x" + "00".repeat(64) + "1b" })).to.be.reverted;
      await expect(send({ ...good, offerSig: "0x" })).to.be.reverted;
      await expect(send({ ...good, offerSig: good.offerSig + "00" })).to.be.reverted;
      // the malleable twin of a valid signature fails too
      const N = 0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n;
      const gs = ethers.Signature.from(good.offerSig);
      const flipped = ethers.concat([gs.r, ethers.toBeHex(N - BigInt(gs.s), 32), ethers.toBeHex(gs.v === 27 ? 28 : 27, 1)]);
      await expect(send({ ...good, offerSig: flipped })).to.be.reverted;
      await send(good);
    });

    it("self-dealing and amounts over the cap fail on the signed path too", async () => {
      const self = await signOpen({ escrow, token, payer, payee: payer, t: mk({ payee: payer.address }) });
      await expect(send(self)).to.be.revertedWithCustomError(escrow, "BadParams");
      const small = await (await ethers.getContractFactory("ServiceEscrow")).deploy(token.target, yen(30000), ethers.ZeroAddress, 0);
      const over = await signOpen({ escrow: small, token, payer, payee, t: mk({ amount: yen(30001) }) });
      await expect(send(over, relayer, small)).to.be.revertedWithCustomError(small, "BadParams");
      const ok = await signOpen({ escrow: small, token, payer, payee, t: mk({ amount: yen(30000) }) });
      await send(ok, relayer, small);
    });
  });

  describe("Actions", () => {
    let id;
    beforeEach(async () => {
      ({ id } = await openBySig({ ...ctx, t: mk({ rejects: 1 }) }, relayer));
    });
    const by = async (signer, act, arg, { sender, ...over } = {}) => escrow.connect(sender || relayer).actBySig(...(await signAct({ escrow, token, signer, id, act, arg, ...over })));

    it("a whole flow through a relayer: deliver, reject, redeliver, dispute, release; the parties pay no gas", async () => {
      const g = [await ethers.provider.getBalance(payer.address), await ethers.provider.getBalance(payee.address)];
      await by(payee, Act.Deliver, BigInt(HASH));
      await by(payer, Act.Reject);
      await by(payee, Act.Deliver, BigInt(ethers.id("v2")));
      await by(payer, Act.Dispute);
      await by(payer, Act.Release);
      expect(await bal(payee)).to.equal(yen(9500));
      expect(await escrow.feesOwed(platform.address)).to.equal(yen(500));
      await escrow.connect(relayer).pushFees(platform.address);
      expect(await bal(platform)).to.equal(yen(500));
      expect(await bal(relayer)).to.equal(0);
      expect(await bal(escrow.target)).to.equal(0);
      expect([await ethers.provider.getBalance(payer.address), await ethers.provider.getBalance(payee.address)]).to.deep.equal(g);
    });

    it("a signature from anyone but the party does nothing (relayer, outsider, counterparty)", async () => {
      await expect(by(relayer, Act.Release)).to.be.revertedWithCustomError(escrow, "NotPayer");
      await expect(by(attacker, Act.Release)).to.be.revertedWithCustomError(escrow, "NotPayer");
      await expect(by(payee, Act.Release)).to.be.revertedWithCustomError(escrow, "NotPayer");
      await expect(by(attacker, Act.Refund)).to.be.revertedWithCustomError(escrow, "NotPayee");
      await expect(by(payer, Act.Deliver, 1n)).to.be.revertedWithCustomError(escrow, "NotPayee");
      await expect(by(attacker, Act.ProposeSplit, 0n)).to.be.revertedWithCustomError(escrow, "NotParty");
      expect((await escrow.getDeal(id)).status).to.equal(Status.Funded);
    });

    it("a relayer changing the action, argument, deal, nonce or deadline makes the signature invalid", async () => {
      const a = await signAct({ escrow, token, signer: payer, id, act: Act.ProposeSplit, arg: yen(9000) });
      const [, , , actor, nonce, deadline, sig] = a;
      await expect(escrow.connect(relayer).actBySig(id, Act.Release, yen(9000), actor, nonce, deadline, sig)).to.be.reverted; // change the action
      await expect(escrow.connect(relayer).actBySig(id, Act.ProposeSplit, yen(1), actor, nonce, deadline, sig)).to.be.reverted; // change the argument
      await expect(escrow.connect(relayer).actBySig(id, Act.ProposeSplit, yen(9000), actor, nonce, deadline + 1, sig)).to.be.reverted; // change the deadline
      const other = await openBySig({ ...ctx, t: mk() }, relayer);
      await expect(escrow.connect(relayer).actBySig(other.id, Act.ProposeSplit, yen(9000), actor, nonce, deadline, sig)).to.be.reverted; // point it at another deal
      expect((await escrow.getDeal(other.id)).splitProposer).to.equal(ethers.ZeroAddress);
      await escrow.connect(relayer).actBySig(...a);
      expect((await escrow.getDeal(id)).splitPayeeAmount).to.equal(yen(9000));
    });

    it("a signature cannot be used twice, a future nonce cannot be used, an expired one cannot be used", async () => {
      const a = await signAct({ escrow, token, signer: payer, id, act: Act.ProposeSplit, arg: 1n });
      await escrow.connect(relayer).actBySig(...a);
      await expect(escrow.connect(relayer).actBySig(...a)).to.be.revertedWithCustomError(escrow, "BadNonce");
      await expect(by(payer, Act.ProposeSplit, 2n, { nonce: 5n })).to.be.revertedWithCustomError(escrow, "BadNonce");
      const now = await time.latest();
      const late = await signAct({ escrow, token, signer: payer, id, act: Act.Release, deadline: now + 10 });
      await time.increaseTo(now + 11);
      await expect(escrow.connect(relayer).actBySig(...late)).to.be.revertedWithCustomError(escrow, "Expired");
    });

    it("a signature for another contract cannot be used", async () => {
      const other = await (await ethers.getContractFactory("ServiceEscrow")).deploy(token.target, yen(1000000), ethers.ZeroAddress, 0);
      const a = await signAct({ escrow: other, token, signer: payer, id, act: Act.Release, nonce: 0n });
      await expect(escrow.connect(relayer).actBySig(...a)).to.be.reverted;
      expect((await escrow.getDeal(id)).status).to.equal(Status.Funded);
    });

    it("the counterparty acting first does not invalidate my signature (a rejection cannot be griefed away)", async () => {
      await by(payee, Act.Deliver, BigInt(HASH));
      const reject = await signAct({ escrow, token, signer: payer, id, act: Act.Reject }); // signed by the payer, not delivered yet
      await by(payee, Act.ProposeSplit, yen(10000)); // the payee cuts in
      await by(payee, Act.ProposeSplit, yen(9999));
      await escrow.connect(relayer).actBySig(...reject);
      expect((await escrow.getDeal(id)).status).to.equal(Status.Funded);
    });

    it("if one relayer will not deliver a signature, anyone else can (the relayer is replaceable)", async () => {
      await by(payee, Act.Deliver, BigInt(HASH), { sender: attacker }); // the signature is not bound to a relayer
      const release = await signAct({ escrow, token, signer: payer, id, act: Act.Release });
      await escrow.connect(platform).actBySig(...release);
      expect(await bal(payee)).to.equal(yen(9500));
      expect(await bal(attacker)).to.equal(0);
    });

    it("with no relayer at all, the party can send the same action directly", async () => {
      await escrow.connect(payee).markDelivered(id, HASH);
      await escrow.connect(payer).release(id);
      expect(await bal(payee)).to.equal(yen(9500));
    });

    it("an out-of-range action number fails", async () => {
      const d = await domains(escrow, token);
      const deadline = (await time.latest()) + DAY;
      const sig = await payer.signTypedData(d.escrow, ACTION_TYPES, { id, act: 11, arg: 0, actor: payer.address, nonce: 0, deadline });
      const data = escrow.interface.encodeFunctionData("actBySig", [id, 10, 0, payer.address, 0, deadline, sig]).replace(/000a(?=0{64})/, "000b");
      await expect(relayer.sendTransaction({ to: escrow.target, data })).to.be.reverted;
    });
  });
});
