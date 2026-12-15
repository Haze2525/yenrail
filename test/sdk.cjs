const { expect } = require("chai");
const { ethers, network, artifacts } = require("hardhat");
const { time } = require("@nomicfoundation/hardhat-network-helpers");
const Yenrail = require("../sdk/yenrail.js");
const { DAY, yen, deploy } = require("./helpers.cjs");

describe("SDK (yenrail.js)", () => {
  let escrow, token, payer, payee, platform, relayer, stranger;
  let asPayer, asPayee, asStranger, reader, signers;

  const relay = async ({ to, data }) => ({ txHash: await network.provider.request({ method: "eth_sendTransaction", params: [{ from: relayer.address, to, data }] }) });
  const sdk = (signer, over = {}) =>
    Yenrail({ contract: escrow.target, token: token.target, chainId: 31337, provider: network.provider, account: signer && signer.address, relay, pollMs: 5, ...over });
  const input = (over = {}) => ({ orderId: "order-123", payee: payee.address, amount: "10000", fee: "500", feeRecipient: platform.address, deliverInDays: 14, reviewDays: 7, revisionDays: 5, rejects: 1, ...over });
  const code = async (p) => {
    try {
      await p;
    } catch (e) {
      return e.code;
    }
    return "no_error";
  };
  const pay = async (over = {}) => {
    const offer = await asPayee.signOffer({ payer: payer.address, terms: input(over) });
    return asPayer.checkout(offer);
  };

  beforeEach(async () => {
    [payer, payee, platform, relayer, stranger] = await ethers.getSigners();
    ({ token, escrow } = await deploy());
    await token.mint(payer.address, yen(1000000));
    [asPayer, asPayee, asStranger] = [payer, payee, stranger].map((s) => sdk(s));
    reader = sdk(null);
    signers = { payer, payee, other: stranger };
  });

  it("keccak256 matches ethers (including the block-length boundaries)", () => {
    for (const n of [0, 1, 31, 32, 55, 135, 136, 137, 271, 272, 273, 1000]) {
      const bytes = new Uint8Array(n).map((_, i) => (i * 131 + n) & 255);
      expect("0x" + Buffer.from(Yenrail.keccak256(bytes)).toString("hex"), "len " + n).to.equal(ethers.keccak256(bytes));
    }
    expect(Yenrail.refOf("order-123")).to.equal(ethers.id("order-123"));
  });

  it("the SDK's selectors, constants and offer digest match the contract", async () => {
    const { SEL, TOPIC, ERRORS, DISPUTE_EXTENSION } = Yenrail._abi;
    const abi = new ethers.Interface((await artifacts.readArtifact("ServiceEscrow")).abi);
    const erc = new ethers.Interface((await artifacts.readArtifact("MockToken")).abi);
    const tokenFns = ["approve", "allowance", "balanceOf", "decimals", "cancelAuthorization", "transferWithAuthorization"];
    const plain = new ethers.Interface((await artifacts.readArtifact("MockPlainToken")).abi); // a plain token with permit
    const plainFns = { permit: "permit", permitNonces: "nonces" };
    const splitterAbi = new ethers.Interface((await artifacts.readArtifact("PaySplitter")).abi);
    expect(splitterAbi.getFunction("pay").selector, "splitPay").to.equal(SEL.splitPay);
    for (const [name, s] of Object.entries(SEL).filter(([n]) => n !== "splitPay")) expect((plainFns[name] ? plain.getFunction(plainFns[name]) : (tokenFns.includes(name) ? erc : abi).getFunction(name)).selector, name).to.equal(s);
    for (const [name, t] of Object.entries(TOPIC)) expect(abi.getEvent(name).topicHash, name).to.equal(t);
    const errors = [];
    abi.forEachError((e) => errors.push(e.selector));
    const outside = ["SafeERC20FailedOperation(address)", "ERC20InsufficientBalance(address,uint256,uint256)"].map((x) => ethers.id(x).slice(0, 10));
    for (const s of Object.keys(ERRORS)) if (!outside.includes(s)) expect(errors, s).to.include(s);
    for (const s of errors.filter((x) => !["ECDSA", "Reentrancy", "Invalid", "String"].some((p) => abi.getError(x).name.startsWith(p)))) expect(Object.keys(ERRORS), abi.getError(s).name).to.include(s);
    const writable = abi.fragments.filter((f) => f.type === "function" && !["view", "pure"].includes(f.stateMutability)).map((f) => f.selector);
    for (const s of writable) expect(Object.values(SEL), s).to.include(s);
    expect(BigInt(DISPUTE_EXTENSION)).to.equal(await escrow.DISPUTE_EXTENSION());
    expect(Yenrail.ACT.length).to.equal(11);

    const t = await reader.terms(input());
    const deadline = (await time.latest()) + 999;
    expect(await reader.offerDigest(payer.address, t, deadline)).to.equal(await escrow.offerDigest(payer.address, t, deadline));
  });

  it("full flow: offer, payment, delivery, release, fee; the parties pay no gas and the relayer never holds funds", async () => {
    const g = [await ethers.provider.getBalance(payer.address), await ethers.provider.getBalance(payee.address)];
    const steps = [];
    const offer = await asPayee.signOffer({ payer: payer.address, terms: input() });
    const { dealId } = await asPayer.checkout(offer, { onStep: (s) => steps.push(s) });
    expect(steps).to.deep.equal(["sign", "open", "done"]);
    expect((await reader.getDeal(dealId)).status).to.equal("funded");
    expect(await token.allowance(payer.address, escrow.target)).to.equal(0);

    const hash = Yenrail.hashBytes(new TextEncoder().encode("contents of voice.wav"));
    await asPayee.deliver(dealId, hash);
    expect((await reader.getDeal(dealId)).deliveryHash).to.equal(hash);
    await asPayer.release(dealId);
    expect(await token.balanceOf(payee.address)).to.equal(yen(9500));
    expect(await reader.feesOwed(platform.address)).to.equal("500");
    await reader.pushFees(platform.address);
    expect(await token.balanceOf(platform.address)).to.equal(yen(500));
    expect(await token.balanceOf(relayer.address)).to.equal(0);
    expect([await ethers.provider.getBalance(payer.address), await ethers.provider.getBalance(payee.address)]).to.deep.equal(g);
  });

  it("the actions the SDK offers and the actions the contract accepts agree for every role and state", async () => {
    const direct = {
      accept: (c, id) => c.accept.staticCall(id), cancel: (c, id) => c.cancel.staticCall(id), deliver: (c, id) => c.markDelivered.staticCall(id, ethers.ZeroHash),
      release: (c, id) => c.release.staticCall(id), reject: (c, id) => c.reject.staticCall(id), reclaim: (c, id) => c.reclaim.staticCall(id), refund: (c, id) => c.refund.staticCall(id),
      dispute: (c, id) => c.dispute.staticCall(id), extend: (c, id, s) => c.extendDeadline.staticCall(id, Math.max(s.deal.deliverBy, s.now) + DAY),
      proposeSplit: (c, id) => c.proposeSplit.staticCall(id, 1), acceptSplit: (c, id, s) => c.acceptSplit.staticCall(id, s.deal.splitPayeeAmount === "0" ? 0 : ethers.parseUnits(s.deal.splitPayeeAmount, 18)),
      releaseAfterReview: (c, id) => c.releaseAfterReview.staticCall(id),
    };
    let checked = 0;
    const check = async (id, label) => {
      for (const [role, signer] of Object.entries(signers)) {
        const s = await reader.state(id, signer.address);
        expect(s.role).to.equal(role);
        for (const [name, fn] of Object.entries(direct)) {
          let ok = true;
          try {
            await fn(escrow.connect(signer), id, s);
          } catch (e) {
            ok = false;
          }
          expect(ok, `${label} / ${role} / ${name}`).to.equal(s.actions.includes(name));
          checked++;
        }
      }
    };

    // the direct path (starts as offered)
    const a = await sdk(payer, { relay: null }).open(input({ orderId: "a" }));
    await check(a.dealId, "offered");
    await time.increase(15 * DAY);
    await check(a.dealId, "offered, past the deadline");

    const { dealId } = await pay({ orderId: "b" });
    await check(dealId, "funded");
    await asPayer.proposeSplit(dealId, "3000");
    await check(dealId, "funded, payer has proposed a split");
    await asPayee.deliver(dealId);
    await check(dealId, "delivered, rejections left");
    await asPayer.reject(dealId);
    await check(dealId, "after a rejection");
    await asPayee.proposeSplit(dealId, "9000");
    await asPayee.deliver(dealId);
    await check(dealId, "delivered, no rejections left, payee has proposed a split");
    await asPayer.dispute(dealId);
    await check(dealId, "after a dispute");
    await time.increase(7 * DAY);
    await check(dealId, "after a dispute, past the original deadline");
    await time.increase(14 * DAY);
    await check(dealId, "review period over");
    await reader.releaseAfterReview(dealId);
    await check(dealId, "closed");

    const c = await pay({ orderId: "c" });
    await time.increase(15 * DAY);
    await check(c.dealId, "funded, past the delivery deadline");
    expect(checked).to.equal(12 * 3 * 12); // 12 scenes x 3 roles x 12 actions
  });

  it("reserved payment: sign before the funds exist, pay with the same signature once they arrive; it can also be cancelled", async () => {
    const asPoor = sdk(stranger);
    const offer = await asPayee.signOffer({ payer: stranger.address, terms: input({ orderId: "r1" }) });
    expect(await code(asPoor.checkout(offer))).to.equal("insufficient_balance");
    const r = await asPoor.checkout(offer, { reserve: true });
    expect(r.reserved).to.equal(true);
    expect(await code(reader.submitPayment(r.payment))).to.equal("insufficient_balance"); // no balance yet
    await token.mint(stranger.address, yen(10000));
    const { dealId } = await reader.submitPayment(r.payment); // the relayer (server) submits it after the balance arrives
    expect((await reader.getDeal(dealId)).payer.toLowerCase()).to.equal(stranger.address.toLowerCase());

    const offer2 = await asPayee.signOffer({ payer: stranger.address, terms: input({ orderId: "r2" }) });
    const r2 = await asPoor.checkout(offer2, { reserve: true });
    await asPoor.cancelPayment(r2.payment);
    await token.mint(stranger.address, yen(10000));
    expect(await code(reader.submitPayment(r2.payment))).to.equal("token_rejected");
    expect(await token.balanceOf(stranger.address)).to.equal(yen(10000));
  });

  it("if the offer's contents differ from what was signed, the payment fails (reported values are not trusted)", async () => {
    const offer = await asPayee.signOffer({ payer: payer.address, terms: input() });
    const fake = { ...offer, terms: { ...offer.terms, fee: 0n } }; // keep the digest, change only the terms
    expect(await code(asPayer.checkout(fake))).to.equal("bad_signature");
    expect(await code(asStranger.signOffer({ payer: payer.address, terms: input() }))).to.equal("not_payee");
    expect(await code(asStranger.checkout(offer))).to.equal("insufficient_balance");
    await token.mint(stranger.address, yen(10000));
    expect(await code(asStranger.checkout(offer))).to.equal("not_payer");
  });

  it("failures come back before sending, with a reason code", async () => {
    const { dealId } = await pay();
    expect(await code(asStranger.release(dealId))).to.equal("not_payer");
    expect(await code(asPayee.release(dealId))).to.equal("not_payer");
    expect(await code(asPayer.deliver(dealId))).to.equal("not_payee");
    expect(await code(asPayer.reject(dealId))).to.equal("wrong_status");
    expect(await code(asPayer.reclaim(dealId))).to.equal("too_early");
    expect(await code(asPayer.dispute(dealId))).to.equal("wrong_status");
    expect(await code(reader.pushFees(platform.address))).to.equal("nothing_to_push");
    expect(await code(asPayee.signOffer({ payer: payer.address, terms: input({ payee: "0x123" }) }))).to.equal("bad_address");
    expect(await code(asPayee.signOffer({ payer: payer.address, terms: input({ amount: "abc" }) }))).to.equal("bad_amount");
    expect(() => Yenrail({ contract: "0x1", token: token.target })).to.throw();
  });

  it("verify: the server reads the chain and compares order, payee, amount, fee and status", async () => {
    const { dealId } = await pay();
    const want = { dealId, orderId: "order-123", payee: payee.address, payer: payer.address, amount: "10000", fee: "500", feeRecipient: platform.address };
    expect(await reader.verify(want)).to.include({ ok: true });
    const problems = async (over) => (await reader.verify({ ...want, ...over })).problems;
    expect(await problems({ orderId: "order-999" })).to.deep.equal(["order_id"]);
    expect(await problems({ amount: "9999" })).to.deep.equal(["amount"]);
    expect(await problems({ fee: "0" })).to.deep.equal(["fee"]);
    expect(await problems({ payee: stranger.address })).to.deep.equal(["payee"]);
    expect(await problems({ feeRecipient: stranger.address })).to.deep.equal(["fee_recipient"]);
    expect(await problems({ dealId: "99" })).to.deep.equal(["not_found"]);
    await asPayee.refund(dealId);
    expect(await problems({})).to.deep.equal(["status"]);
  });

  it("trace: one deal step by step: when, who acted, who relayed, where the money went", async () => {
    const { dealId } = await pay();
    await asPayee.deliver(dealId, ethers.id("v1"));
    await asPayer.reject(dealId);
    await asPayee.deliver(dealId, ethers.id("v2"));
    await asPayer.release(dealId);
    const t = await reader.trace(dealId);
    const line = t.filter((e) => e.type !== "Schedule").map((e) => e.type + (e.act ? ":" + e.act : ""));
    expect(line).to.deep.equal(["Opened", "Acted:deliver", "Acted:reject", "Acted:deliver", "Acted:release", "Closed"]);
    const low = (a) => a.toLowerCase();
    expect(t[0]).to.include({ amount: "10000", fee: "500", bySignatures: true, relayed: true });
    expect(low(t[0].payer)).to.equal(low(payer.address));
    for (const e of t) expect(low(e.sender), "relayed by").to.equal(low(relayer.address));
    const acted = t.filter((e) => e.type === "Acted");
    expect(acted.map((e) => low(e.actor))).to.deep.equal([payee, payer, payee, payer].map((s) => low(s.address)));
    expect(acted[2].deliveryHash).to.equal(ethers.id("v2"));
    const closed = t.at(-1);
    expect(closed).to.include({ toPayee: "9500", toPayer: "0", fee: "500", reason: "released" });
    expect(t.every((e, i) => i === 0 || e.at >= t[i - 1].at)).to.equal(true);
  });

  it("reconcile: the amount recomputed from events matches the contract balance, and a drift is detected", async () => {
    const a = await pay({ orderId: "a" });
    const b = await pay({ orderId: "b", amount: "3000", fee: "150" });
    await pay({ orderId: "c", amount: "777", fee: "0" });
    await asPayer.release(a.dealId);
    await asPayee.refund(b.dealId);
    let r = await reader.reconcile();
    expect(r).to.include({ ok: true, balance: "1277", openTotal: "777", feesOwed: "500", diff: "0" });
    expect(r.openDeals).to.deep.equal(["3"]);
    await reader.pushFees(platform.address);
    r = await reader.reconcile();
    expect(r).to.include({ ok: true, balance: "777", feesOwed: "0" });
    await token.mint(escrow.target, yen(1)); // one unit arrives from outside the contract's logic
    r = await reader.reconcile();
    expect(r).to.include({ ok: false, diff: "1" });
  });

  it("a node that reads logs over 100 blocks at most: events and reconcile read the range in pieces and miss nothing", async () => {
    const fromBlock = await ethers.provider.getBlockNumber(); // read from here: the deals below, 300 blocks apart
    const a = await pay({ orderId: "a" });
    await network.provider.send("hardhat_mine", ["0x12c"]); // 300 empty blocks between the deals
    await pay({ orderId: "b", amount: "3000", fee: "150" });
    await asPayer.release(a.dealId);
    let asked = 0;
    let refused = 0;
    const limited = {
      request: async (args) => {
        if (args.method === "eth_getLogs") {
          asked++;
          const q = args.params[0];
          const to = q.toBlock === "latest" ? Number(await network.provider.send("eth_blockNumber", [])) : Number(q.toBlock);
          if (to - Number(q.fromBlock) + 1 > 100) {
            refused++;
            throw Object.assign(new Error("ranges over 100 blocks are not supported on freetier"), { code: 35 });
          }
        }
        return network.provider.request(args);
      },
    };
    const all = await sdk(null, { fromBlock }).events();
    expect(all.length).to.be.greaterThan(4);
    const limitedReader = sdk(null, { provider: limited, logChunk: 1000, fromBlock });
    expect((await limitedReader.events()).map((e) => e.txHash + e.logIndex)).to.deep.equal(all.map((e) => e.txHash + e.logIndex));
    expect(refused).to.be.greaterThan(0);
    const before = asked;
    expect(await limitedReader.reconcile()).to.deep.equal(await sdk(null, { fromBlock }).reconcile());
    expect(asked - before, "the piece size that worked is kept: no whole-range try again").to.be.lessThan(10);
  });

  it("journal: every movement of money as one row, deferred payouts marked unsettled, and the rows add up to the contract balance", async () => {
    const a = await pay({ orderId: "a" });
    const b = await pay({ orderId: "b", amount: "3000", fee: "150" });
    const c = await pay({ orderId: "c", amount: "2000", fee: "100" });
    await asPayer.release(a.dealId);
    await asPayee.refund(b.dealId);
    await token.setBlocked(payee.address, true); // the issuer freezes the payee
    await asPayee.deliver(c.dealId, ethers.id("c"));
    await asPayer.release(c.dealId);
    await token.setBlocked(payee.address, false);
    await reader.pushPayout(payee.address);
    await reader.pushFees(platform.address);

    const rows = await reader.journal();
    const low = (x) => x.toLowerCase();
    expect(rows.map((r) => r.kind + ":" + r.amount + (r.settled ? "" : "*"))).to.deep.equal([
      "deposit:10000", "deposit:3000", "deposit:2000",
      "payout:9500", "fee_accrued:500*",
      "refund:3000",
      "payout:1900*", "fee_accrued:100*",
      "payout_pushed:1900", "fee_paid:600",
    ]);
    expect(rows[0].ref).to.equal(Yenrail.refOf("a"));
    expect(rows[5]).to.include({ reason: "refunded", dealId: b.dealId });
    expect(low(rows[5].to)).to.equal(low(payer.address));
    expect(rows.every((r) => r.at > 0 && r.date.endsWith("Z") && r.txHash.startsWith("0x"))).to.equal(true);

    // the books: what came in minus what went out equals what the contract holds
    const sum = (k, f) => rows.filter((r) => k.includes(r.kind) && (!f || f(r))).reduce((s, r) => s + yen(r.amount), 0n);
    const held = sum(["deposit"]) - sum(["payout", "refund"], (r) => r.settled) - sum(["payout_pushed", "fee_paid"]);
    expect(held).to.equal(await token.balanceOf(escrow.target));
    expect(held).to.equal(0n);

    // one party's view: the payee's own statement
    const mine = await reader.journal(null, { account: payee.address });
    expect(mine.map((r) => r.direction + ":" + r.kind + ":" + r.amount)).to.deep.equal(["in:payout:9500", "in:payout:1900", "in:payout_pushed:1900"]);
    const plat = await reader.journal(null, { account: platform.address });
    expect(plat.map((r) => r.kind + ":" + r.amount)).to.deep.equal(["fee_accrued:500", "fee_accrued:100", "fee_paid:600"]);

    // CSV for a spreadsheet: header, one line per row, formula-looking cells neutralised
    const csv = Yenrail.toCsv(mine);
    const lines = csv.trim().split("\r\n");
    expect(lines[0].startsWith("date,kind,dealId,ref,from,to,amount,settled,direction")).to.equal(true);
    expect(lines.length).to.equal(4);
    expect(Yenrail.toCsv([{ a: "=1+1", b: 'say "hi", ok', c: "-5", d: "-x" }], ["a", "b", "c", "d"])).to.equal("a,b,c,d\r\n'=1+1,\"say \"\"hi\"\", ok\",-5,'-x\r\n");
  });

  it("journal starting after a deal opened still names its parties (read from the contract)", async () => {
    const a = await pay({ orderId: "late" });
    const from = (await ethers.provider.getBlockNumber()) + 1;
    await asPayer.release(a.dealId);
    const rows = await reader.journal({ fromBlock: from });
    expect(rows.map((r) => r.kind)).to.deep.equal(["payout", "fee_accrued"]);
    expect(rows[0].to.toLowerCase()).to.equal(payee.address.toLowerCase());
    expect(rows[0].ref).to.equal(Yenrail.refOf("late"));
  });

  it("without a relayer (sending directly) the same SDK does everything", async () => {
    const dp = sdk(payer, { relay: null });
    const de = sdk(payee, { relay: null });
    const steps = [];
    const { dealId } = await dp.open(input(), { onStep: (s) => steps.push(s) });
    expect(steps).to.deep.equal(["approve", "open", "done"]);
    await de.accept(dealId);
    await de.deliver(dealId, ethers.id("x"));
    await dp.release(dealId);
    expect(await token.balanceOf(payee.address)).to.equal(yen(9500));
    const t = await reader.trace(dealId);
    expect(t[0].relayed).to.equal(false);
  });
});
