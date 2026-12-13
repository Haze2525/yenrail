// Randomised operation sequences: invariants that must hold in any order, for any caller, at any time.
//   FUZZ_RUNS (default 30), FUZZ_STEPS (steps per run, default 80), FUZZ_SEED (default 1)
const { expect } = require("chai");
const { ethers, network } = require("hardhat");
const { time } = require("@nomicfoundation/hardhat-network-helpers");
const Yenrail = require("../sdk/yenrail.js");
const { DAY, Act, Status, deploy, signOpen, signAct, signAllowanceOpen } = require("./helpers.cjs");

const RUNS = Number(process.env.FUZZ_RUNS || 30);
const STEPS = Number(process.env.FUZZ_STEPS || 80);
const SEED = Number(process.env.FUZZ_SEED || 1);

function rng(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

describe(`Randomised operations (${RUNS} runs x ${STEPS} steps, seed ${SEED})`, () => {
  it("in any order: funds are neither created nor lost; they only go to the parties and fee recipients; outsiders and the relayer gain nothing; events alone explain every balance; everything can always be withdrawn in the end", async function () {
    this.timeout(0);
    const all = await ethers.getSigners();
    const payers = all.slice(0, 3);
    const payees = all.slice(3, 6);
    const recipients = all.slice(6, 8);
    const attacker = all[8];
    const relayer = all[9];
    const people = [...payers, ...payees, ...recipients, attacker, relayer];
    const MINT = ethers.parseUnits("1000000", 18);
    const stats = { ok: 0, reverted: 0, opened: 0, closed: 0, replays: 0 };
    const reasons = {};
    const acts = {};

    for (let run = 0; run < RUNS; run++) {
      const rand = rng(SEED * 1000 + run);
      const int = (n) => Math.floor(rand() * n);
      const pick = (arr) => arr[int(arr.length)];
      const big = (max) => (BigInt(Math.floor(rand() * 1e9)) * max) / 1000000000n;

      // every other run: an escrow with a project fee (1 JPYC to a project address that is also a fee recipient sometimes)
      const P = run % 2 ? ethers.parseUnits("1", 18) : 0n;
      const projectTo = P ? recipients[run % recipients.length].address : ethers.ZeroAddress;
      const { token, escrow } = await deploy(100000, { recipient: projectTo, fee: P });
      for (const p of payers) await token.mint(p.address, MINT);
      const supply = MINT * BigInt(payers.length);
      const deals = new Map(); // id -> snapshot taken when the deal opened
      const usedSigs = []; // signatures that went through (reused for replay attacks)
      const expected = new Map(people.map((p) => [p.address, 0n])); // balances computed from events
      for (const p of payers) expected.set(p.address, MINT);
      let owedTotal = 0n;
      const owed = new Map();
      const payOwed = new Map(); // payouts the token refused, recorded in the contract

      const attempt = async (fn, tag) => {
        try {
          const tx = await fn();
          const receipt = await tx.wait();
          stats.ok++;
          for (const log of receipt.logs) {
            if (log.address !== escrow.target) continue;
            const e = escrow.interface.parseLog(log);
            if (e.name === "Opened") {
              const [id, , payer, , amount] = e.args;
              deals.set(id, { ...(await escrow.getDeal(id)).toObject(), open: true });
              expected.set(payer, expected.get(payer) - amount);
              stats.opened++;
            } else if (e.name === "Closed") {
              const [id, toPayee, toPayer, fee, reason] = e.args;
              const d = deals.get(id);
              expect(d.open, "a closed deal closed again").to.equal(true);
              expect(toPayee + toPayer + fee, "payouts do not add up to the amount").to.equal(d.amount);
              expect(fee <= d.fee, "the fee exceeded the agreed fee").to.equal(true);
              d.open = false;
              expected.set(d.payee, expected.get(d.payee) + toPayee);
              expected.set(d.payer, expected.get(d.payer) + toPayer);
              const project = fee < P ? fee : P;
              expect(d.fee >= P, "a deal opened with a fee below the project fee").to.equal(true);
              owed.set(projectTo, (owed.get(projectTo) || 0n) + project);
              owed.set(d.feeRecipient, (owed.get(d.feeRecipient) || 0n) + fee - project);
              owedTotal += fee;
              stats.closed++;
              const r = ethers.decodeBytes32String(reason);
              reasons[r] = (reasons[r] || 0) + 1;
            } else if (e.name === "PayoutDeferred") {
              const [, recipient, amount] = e.args; // a deferred payout sits in the contract's ledger, not in the recipient's balance
              expected.set(recipient, expected.get(recipient) - amount);
              payOwed.set(recipient, (payOwed.get(recipient) || 0n) + amount);
              owedTotal += amount;
              stats.deferred = (stats.deferred || 0) + 1;
            } else if (e.name === "PayoutPushed") {
              const [recipient, amount] = e.args;
              expected.set(recipient, expected.get(recipient) + amount);
              payOwed.set(recipient, payOwed.get(recipient) - amount);
              owedTotal -= amount;
            } else if (e.name === "FeesPushed") {
              const [recipient, amount] = e.args;
              expected.set(recipient, (expected.get(recipient) || 0n) + amount);
              owed.set(recipient, owed.get(recipient) - amount);
              owedTotal -= amount;
            }
          }
          return true;
        } catch (e) {
          stats.reverted++;
          return false;
        }
      };

      const randomTerms = (payee) => ({
        payee: payee.address,
        amount: 1n + big(ethers.parseUnits("120000", 18)), // includes amounts over the cap (100,000)
        feeRecipient: rand() < 0.1 ? ethers.ZeroAddress : pick(recipients).address,
        fee: 0n,
        deliverWithin: 1 + int(40 * DAY),
        reviewPeriod: DAY + int(29 * DAY),
        revisionPeriod: DAY + int(19 * DAY), // a deal with rejections needs at least a day (MIN_REVISION_PERIOD)
        rejects: int(4),
        ref: ethers.id("o" + run + "-" + rand()),
      });

      for (let step = 0; step < STEPS; step++) {
        const roll = rand();
        const ids = [...deals.keys()];
        const id = ids.length ? pick(ids) : 1n;
        const anyone = pick(people);

        if (roll < 0.16 || !ids.length) {
          // open (directly or by signature); sometimes with the payer or the attacker as payee
          const payer = rand() < 0.9 ? pick(payers) : attacker;
          const payee = rand() < 0.9 ? pick(payees) : pick([payer, attacker]);
          const t = randomTerms(payee);
          t.fee = t.feeRecipient === ethers.ZeroAddress ? P : big(t.amount + (rand() < 0.05 ? 10n : 0n));
          if (P && step % 23 === 0) t.fee = P - 1n; // below the project fee: must be refused
          const way = rand();
          if (way < 0.34) {
            await token.connect(payer).approve(escrow.target, t.amount).catch(() => {});
            await attempt(() => escrow.connect(payer).open(t));
          } else if (way < 0.67) {
            // allowance + payment signature (the any-token path); the allowance is sometimes left larger than needed
            await token.connect(payer).approve(escrow.target, rand() < 0.5 ? t.amount : ethers.MaxUint256).catch(() => {});
            const args = await signAllowanceOpen({ escrow, token, payer, payee, t });
            const sent = await attempt(() => escrow.connect(relayer).openWithAllowance(...args));
            if (sent) {
              stats.byAllowance = (stats.byAllowance || 0) + 1;
              usedSigs.push(() => escrow.connect(attacker).openWithAllowance(...args));
            }
          } else {
            const o = await signOpen({ escrow, token, payer, payee, t });
            const sent = await attempt(() => escrow.connect(relayer).openWithSignatures(o.payer, o.t, o.offerDeadline, o.offerSig, o.validAfter, o.validBefore, o.authSig));
            if (sent) usedSigs.push(() => escrow.connect(attacker).openWithSignatures(o.payer, o.t, o.offerDeadline, o.offerSig, o.validAfter, o.validBefore, o.authSig));
          }
        } else if (roll < 0.70) {
          // a party action, by a random caller with a random argument
          const d = deals.get(id);
          const who = rand() < 0.8 ? pick(all.filter((s) => s.address === d.payer || s.address === d.payee)) : anyone;
          // 70% chosen from actions that should pass right now, 30% fully random (actions that should fail)
          const live = await escrow.getDeal(id);
          const t = await time.latest();
          const isPayer = who.address === d.payer;
          const isPayee = who.address === d.payee;
          const valid = [];
          if (live.status === Status.Offered) {
            if (isPayer) valid.push(Act.Cancel);
            if (isPayee) valid.push(Act.Accept, Act.Accept, Act.Accept, Act.Refund);
          } else if (live.status === Status.Funded) {
            if (isPayer) valid.push(Act.Release, Act.Extend, Act.Reclaim, Act.ProposeSplit);
            if (isPayee) valid.push(Act.Deliver, Act.Deliver, Act.Deliver, Act.Refund, Act.ProposeSplit);
          } else if (live.status === Status.Delivered) {
            if (isPayer) valid.push(Act.Release, Act.Reject, Act.Reject, Act.Dispute, Act.ProposeSplit);
            if (isPayer && live.rejectsLeft === 0n && !live.disputed) valid.push(Act.Dispute, Act.Dispute); // the only time it can pass
            if (isPayee) valid.push(Act.Refund, Act.ProposeSplit);
          }
          if (live.splitProposer !== ethers.ZeroAddress && live.splitProposer !== who.address && (isPayer || isPayee)) valid.push(Act.AcceptSplit, Act.AcceptSplit);
          const act = valid.length && rand() < 0.7 ? pick(valid) : int(11);
          let arg = 0n;
          if (act === Act.Deliver) arg = BigInt(ethers.id("f" + rand()));
          if (act === Act.ProposeSplit) arg = big(d.amount + (rand() < 0.1 ? 5n : 0n));
          if (act === Act.AcceptSplit) arg = rand() < 0.8 ? (await escrow.getDeal(id)).splitPayeeAmount : big(d.amount);
          if (act === Act.Extend) arg = BigInt((await time.latest()) + int(500 * DAY));
          if (rand() < 0.5) {
            const c = escrow.connect(who);
            const direct = [
              () => c.accept(id), () => c.cancel(id), () => c.markDelivered(id, ethers.toBeHex(arg, 32)), () => c.release(id), () => c.reject(id), () => c.reclaim(id),
              () => c.refund(id), () => c.proposeSplit(id, arg), () => c.acceptSplit(id, arg), () => c.extendDeadline(id, arg), () => c.dispute(id),
            ];
            if (await attempt(direct[act])) acts[act] = (acts[act] || 0) + 1;
          } else {
            const args = await signAct({ escrow, token, signer: who, id, act, arg });
            const sent = await attempt(() => escrow.connect(relayer).actBySig(...args));
            if (sent) {
              acts[act] = (acts[act] || 0) + 1;
              usedSigs.push(() => escrow.connect(attacker).actBySig(...args));
            }
          }
        } else if (roll < 0.78) {
          await attempt(() => escrow.connect(anyone).releaseAfterReview(id));
        } else if (roll < 0.84) {
          if (rand() < 0.5) await attempt(() => escrow.connect(anyone).pushFees(pick([...recipients, attacker, relayer]).address));
          else await attempt(() => escrow.connect(anyone).pushPayout(pick([...payers, ...payees, attacker, relayer]).address));
        } else if (roll < 0.90 && usedSigs.length) {
          // replay a signature that already went through; it must never pass
          const replayed = await attempt(pick(usedSigs));
          expect(replayed, "a replayed signature went through").to.equal(false);
          stats.replays++;
        } else if (roll < 0.95) {
          await time.increase(int(12 * DAY));
        } else if (roll < 0.98) {
          await token.setBlocked(pick([...payers, ...payees, ...recipients]).address, rand() < 0.5); // issuer freezes or unfreezes an address
        } else {
          await token.setPaused(rand() < 0.5); // issuer pauses or unpauses the token
        }

        // ── invariants after every step ──
        let openTotal = 0n;
        for (const [did, d] of deals) if (d.open) openTotal += d.amount;
        expect(await token.balanceOf(escrow.target), `run ${run} step ${step}: contract balance = open deals + fees owed + deferred payouts`).to.equal(openTotal + owedTotal);
        expect(await token.balanceOf(attacker.address), "the attacker gained").to.equal(expected.get(attacker.address));
        expect(await token.balanceOf(relayer.address), "the relayer gained").to.equal(0n);
      }

      // ── invariants after every run ──
      let sum = await token.balanceOf(escrow.target);
      for (const p of people) {
        const b = await token.balanceOf(p.address);
        expect(b, `run ${run}: balance computed from events vs actual balance (${p.address})`).to.equal(expected.get(p.address));
        sum += b;
      }
      expect(sum, "total supply").to.equal(supply);
      expect(await token.totalSupply()).to.equal(supply);
      for (const r of people) expect(await escrow.feesOwed(r.address), "fee ledger").to.equal(owed.get(r.address) || 0n);
      for (const r of people) expect(await escrow.payoutsOwed(r.address), "deferred payout ledger").to.equal(payOwed.get(r.address) || 0n);
      for (const [id, d] of deals) {
        const nowD = await escrow.getDeal(id);
        for (const k of ["payer", "payee", "feeRecipient", "amount", "fee", "ref"]) expect(nowD[k], `deal ${id}: ${k} changed after opening`).to.equal(d[k]);
        expect(nowD.status === Status.Closed, "closed or not").to.equal(!d.open);
      }
      // the attacker gained nothing from deals they are not a party to (only from deals they opened or were payee of)
      const sdk = Yenrail({ contract: escrow.target, token: token.target, chainId: 31337, provider: network.provider });
      expect((await sdk.reconcile()).ok, "SDK reconcile").to.equal(true);

      // ── nothing is ever stuck: lift every freeze and pause, move time forward, and every open deal can be closed ──
      await token.setPaused(false);
      for (const p of people) await token.setBlocked(p.address, false);
      await time.increase(800 * DAY);
      for (const [id, d] of deals) {
        if (!d.open) continue;
        const st = (await escrow.getDeal(id)).status;
        const payer = all.find((s) => s.address === d.payer);
        if (st === Status.Offered) expect(await attempt(() => escrow.connect(payer).cancel(id)), "cannot cancel an offered deal").to.equal(true);
        else if (st === Status.Funded) expect(await attempt(() => escrow.connect(payer).reclaim(id)), "cannot reclaim an expired deal").to.equal(true);
        else expect(await attempt(() => escrow.connect(relayer).releaseAfterReview(id)), "cannot release after the review period").to.equal(true);
      }
      for (const r of people) if ((owed.get(r.address) || 0n) > 0n) expect(await attempt(() => escrow.connect(relayer).pushFees(r.address))).to.equal(true);
      for (const r of people) if ((payOwed.get(r.address) || 0n) > 0n) expect(await attempt(() => escrow.connect(relayer).pushPayout(r.address)), "cannot push a deferred payout").to.equal(true);
      expect(await token.balanceOf(escrow.target), "funds left in the contract at the end").to.equal(0n);
      let finalSum = 0n;
      for (const p of people) finalSum += await token.balanceOf(p.address);
      expect(finalSum).to.equal(supply);
      expect(await token.balanceOf(relayer.address)).to.equal(0n);
    }
    console.log(`      passed ${stats.ok}, rejected ${stats.reverted}, deals opened ${stats.opened}, closed ${stats.closed}, replay attempts ${stats.replays} (0 went through)`);
    console.log(`      opened through the allowance path ${stats.byAllowance || 0}, payouts deferred ${stats.deferred || 0}`);
    console.log(`      close reasons ${JSON.stringify(reasons)}`);
    expect(stats.opened).to.be.greaterThan(RUNS * 3);
    console.log(`      actions that passed ${JSON.stringify(Object.fromEntries(Object.entries(Act).map(([k, v]) => [k, acts[v] || 0])))}`);
    if (RUNS >= 20) {
      expect(Object.keys(reasons).length, "all six ways of closing were exercised").to.equal(6);
      for (const [name, v] of Object.entries(Act)) expect(acts[v] || 0, `action ${name} passed at least once`).to.be.greaterThan(0);
    }
  });
});
