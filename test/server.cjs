const { expect } = require("chai");
const { ethers, network } = require("hardhat");
const { time } = require("@nomicfoundation/hardhat-network-helpers");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const Yenrail = require("../sdk/yenrail.js");
const { createRelay } = require("../server/relay.cjs");
const { createWatcher } = require("../server/watcher.cjs");
const { DAY, yen, Act, deploy, terms, signOpen, signAct } = require("./helpers.cjs");

describe("Server: relayer and watcher", () => {
  let escrow, token, payer, payee, platform, relayerSigner, attacker, payer2, dir, relay, watcher, reader, orders, notices, sanctioned, wallets;

  const order = (over = {}) => {
    const t = terms({ payee: payee.address, feeRecipient: platform.address, reviewPeriod: 14 * DAY, ...over });
    orders.set(t.ref, t);
    return t;
  };
  const openSigned = async (t, who = payer, userId = "u-payer") => {
    const o = await signOpen({ escrow, token, payer: who, payee, t });
    const data = escrow.interface.encodeFunctionData("openWithSignatures", [o.payer, o.t, o.offerDeadline, o.offerSig, o.validAfter, o.validBefore, o.authSig]);
    const r = await relay.send({ to: escrow.target, data }, { userId });
    await ethers.provider.getTransactionReceipt(r.txHash);
    return { id: await escrow.dealCount(), ...r };
  };
  const actData = async (signer, id, act, arg = 0n) => escrow.interface.encodeFunctionData("actBySig", await signAct({ escrow, token, signer, id, act, arg }));
  const code = async (p) => {
    try {
      await p;
    } catch (e) {
      return e.code;
    }
    return "no_error";
  };

  beforeEach(async () => {
    [payer, payee, platform, relayerSigner, attacker, payer2] = await ethers.getSigners();
    await network.provider.send("hardhat_setBalance", [relayerSigner.address, "0x3635C9ADC5DEA00000"]); // restore what an earlier test spent
    ({ token, escrow } = await deploy());
    await token.mint(payer.address, yen(500000));
    await token.mint(payer2.address, yen(500000));
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "escrow-server-"));
    orders = new Map();
    notices = [];
    sanctioned = new Set();
    wallets = { "u-payer": payer.address, "u-payee": payee.address, "u-payer2": payer2.address, "u-attacker": attacker.address };
    const fromBlock = await ethers.provider.getBlockNumber();
    reader = Yenrail({ contract: escrow.target, token: token.target, chainId: 31337, provider: network.provider, fromBlock });
    let w;
    relay = createRelay({
      signer: relayerSigner,
      escrow: escrow.target,
      token: token.target,
      wallets: (u) => wallets[u] || null,
      expectedOffer: async (userId, payerAddr, t) => orders.get(t.ref) || null,
      sanctions: async (a) => sanctioned.has(a.toLowerCase()),
      redeemTargets: (a) => a.toLowerCase() === platform.address.toLowerCase(), // in tests the platform wallet stands in for the issuer's redemption address
      openTotal: () => (w ? w.openTotal() : 0n),
      userOpenTotal: (u) => (w ? w.userOpenTotal(wallets[u]) : 0n),
      limits: { perUserPerDay: 8, userOpenMax: yen(60000), globalOpenMax: yen(100000) },
      ledgerPath: path.join(dir, "relay.jsonl"),
    });
    w = watcher = createWatcher({
      reader,
      provider: ethers.provider,
      statePath: path.join(dir, "state.json"),
      relay,
      fromBlock,
      notify: async (n) => {
        notices.push(n);
        return true;
      },
    });
  });

  afterEach(async () => {
    fs.rmSync(dir, { recursive: true, force: true });
    await network.provider.send("hardhat_setBalance", [relayerSigner.address, "0x3635C9ADC5DEA00000"]); // the same account relays in other tests: restore its balance
  });

  describe("What the relayer refuses", () => {
    it("anything outside the allowlist (token transfers, approvals, other escrow functions, other targets)", async () => {
      const bad = [
        { to: token.target, data: token.interface.encodeFunctionData("transfer", [attacker.address, 1]) },
        { to: token.target, data: token.interface.encodeFunctionData("approve", [attacker.address, 1]) },
        { to: escrow.target, data: escrow.interface.encodeFunctionData("release", [1]) }, // the relayer pretending to be the user
        { to: escrow.target, data: escrow.interface.encodeFunctionData("open", [order()]) },
        { to: attacker.address, data: "0x" },
        { to: escrow.target, data: "0xdeadbeef" },
      ];
      for (const tx of bad) expect(await code(relay.send(tx, { userId: "u-payer" }))).to.equal("not_allowed");
    });

    it("anything not signed by the signed-in user (someone else's deal, impersonation)", async () => {
      const { id } = await openSigned(order());
      expect(await code(relay.send({ to: escrow.target, data: await actData(payer, id, Act.Release) }, { userId: "u-payee" }))).to.equal("not_owner");
      expect(await code(relay.send({ to: escrow.target, data: await actData(attacker, id, Act.Release) }, { userId: "u-attacker" }))).to.equal("not_party");
      const o = await signOpen({ escrow, token, payer, payee, t: order() });
      const data = escrow.interface.encodeFunctionData("openWithSignatures", [o.payer, o.t, o.offerDeadline, o.offerSig, o.validAfter, o.validBefore, o.authSig]);
      expect(await code(relay.send({ to: escrow.target, data }, { userId: "u-attacker" }))).to.equal("not_owner");
    });

    it("a payment whose terms differ from the server's order, even with valid signatures", async () => {
      const t = order();
      orders.set(t.ref, { ...t, fee: t.fee + 1n }); // the order's fee and the signed terms differ
      const o = await signOpen({ escrow, token, payer, payee, t });
      const data = escrow.interface.encodeFunctionData("openWithSignatures", [o.payer, o.t, o.offerDeadline, o.offerSig, o.validAfter, o.validBefore, o.authSig]);
      expect(await code(relay.send({ to: escrow.target, data }, { userId: "u-payer" }))).to.equal("terms_mismatch");
      const unknown = await signOpen({ escrow, token, payer, payee, t: terms({ payee: payee.address, feeRecipient: platform.address }) });
      const data2 = escrow.interface.encodeFunctionData("openWithSignatures", [unknown.payer, unknown.t, unknown.offerDeadline, unknown.offerSig, unknown.validAfter, unknown.validBefore, unknown.authSig]);
      expect(await code(relay.send({ to: escrow.target, data: data2 }, { userId: "u-payer" }))).to.equal("no_order");
    });

    it("a party on a sanctions list", async () => {
      sanctioned.add(payee.address.toLowerCase());
      const o = await signOpen({ escrow, token, payer, payee, t: order() });
      const data = escrow.interface.encodeFunctionData("openWithSignatures", [o.payer, o.t, o.offerDeadline, o.offerSig, o.validAfter, o.validBefore, o.authSig]);
      expect(await code(relay.send({ to: escrow.target, data }, { userId: "u-payer" }))).to.equal("sanctioned");
    });

    it("limits: open total per user, open total for the site, calls per day", async () => {
      await openSigned(order({ amount: yen(30000), fee: yen(1500) }));
      await watcher.poll();
      await openSigned(order({ amount: yen(30000), fee: yen(1500) }));
      await watcher.poll();
      expect(await code(openSigned(order({ amount: yen(1), fee: 0n })))).to.equal("user_cap"); // the payer may have 60,000 open
      await openSigned(order({ amount: yen(40000), fee: 0n }), payer2, "u-payer2");
      await watcher.poll();
      expect(await code(openSigned(order({ amount: yen(1), fee: 0n }), payer2, "u-payer2"))).to.equal("global_cap"); // the site may have 100,000 open
      for (let i = 0; i < 6; i++) await relay.send({ to: escrow.target, data: await actData(payer, 1n, Act.ProposeSplit, BigInt(i)) }, { userId: "u-payer" });
      expect(await code(relay.send({ to: escrow.target, data: await actData(payer, 1n, Act.ProposeSplit, 9n) }, { userId: "u-payer" }))).to.equal("rate_limited");
    });

    it("a relayed redemption transfer goes only from the user's own wallet to an allowed destination", async () => {
      await token.mint(payee.address, yen(5000));
      const d = { name: "JPY Coin", version: "1", chainId: 31337, verifyingContract: token.target };
      const types = { TransferWithAuthorization: [{ name: "from", type: "address" }, { name: "to", type: "address" }, { name: "value", type: "uint256" }, { name: "validAfter", type: "uint256" }, { name: "validBefore", type: "uint256" }, { name: "nonce", type: "bytes32" }] };
      const mk = async (to) => {
        const m = { from: payee.address, to, value: yen(3000), validAfter: 0, validBefore: (await time.latest()) + 3600, nonce: ethers.hexlify(ethers.randomBytes(32)) };
        const s = ethers.Signature.from(await payee.signTypedData(d, types, m));
        return token.interface.encodeFunctionData("transferWithAuthorization", [m.from, m.to, m.value, m.validAfter, m.validBefore, m.nonce, s.v, s.r, s.s]);
      };
      expect(await code(relay.send({ to: token.target, data: await mk(attacker.address) }, { userId: "u-payee" }))).to.equal("not_allowed");
      expect(await code(relay.send({ to: token.target, data: await mk(platform.address) }, { userId: "u-payer" }))).to.equal("not_owner");
      await relay.send({ to: token.target, data: await mk(platform.address) }, { userId: "u-payee" });
      expect(await token.balanceOf(platform.address)).to.equal(yen(3000));
    });

    it("a call that fails simulation is not sent; without gas money nothing is sent and the user is told to send directly", async () => {
      const { id } = await openSigned(order());
      expect(await code(relay.send({ to: escrow.target, data: await actData(payer, id, Act.Reject) }, { userId: "u-payer" }))).to.equal("would_revert");
      await network.provider.send("hardhat_setBalance", [relayerSigner.address, "0x1"]);
      expect(await code(relay.send({ to: escrow.target, data: await actData(payer, id, Act.Release) }, { userId: "u-payer" }))).to.equal("relayer_low_funds");
      await escrow.connect(payer).release(id); // sent directly by the party, it passes
      expect(await token.balanceOf(payee.address)).to.equal(yen(9500));
    });

    it("ten calls at once go out in order and all pass (no nonce collisions)", async () => {
      const ts = Array.from({ length: 10 }, () => order({ amount: yen(1000), fee: yen(50) }));
      const datas = [];
      for (const t of ts) {
        const o = await signOpen({ escrow, token, payer, payee, t });
        datas.push(escrow.interface.encodeFunctionData("openWithSignatures", [o.payer, o.t, o.offerDeadline, o.offerSig, o.validAfter, o.validBefore, o.authSig]));
      }
      relay.limits.perUserPerDay = 100;
      const results = await Promise.all(datas.map((data) => relay.send({ to: escrow.target, data }, { userId: "u-payer" })));
      for (const r of results) expect((await ethers.provider.getTransactionReceipt(r.txHash)).status).to.equal(1);
      expect(await escrow.dealCount()).to.equal(10n);
    });

    it("a stuck transaction is reported and resent with the same nonce and higher fees; the call runs once", async () => {
      const t = order();
      const o = await signOpen({ escrow, token, payer, payee, t });
      const data = escrow.interface.encodeFunctionData("openWithSignatures", [o.payer, o.t, o.offerDeadline, o.offerSig, o.validAfter, o.validBefore, o.authSig]);
      // coverage runs with a huge gas limit per transaction; give the relayer enough for a replacement at the network fee
      await network.provider.send("hardhat_setBalance", [relayerSigner.address, "0x" + (10n ** 30n).toString(16)]);
      await network.provider.send("evm_setAutomine", [false]);
      try {
        const { txHash } = await relay.send({ to: escrow.target, data }, { userId: "u-payer" });
        let h = await relay.health({ stuckAfterMs: 0 });
        expect(h).to.include({ pending: 1, stuck: true });
        expect((await watcher.check()).map((a) => a.code)).to.not.include("relayer_stuck"); // the default waits 5 minutes
        expect(await relay.speedUp()).to.deep.equal([]); // too young to replace by default
        const oldTx = await ethers.provider.getTransaction(txHash);
        const [r] = await relay.speedUp({ minAgeMs: 0 });
        expect(r.oldTxHash).to.equal(txHash);
        expect(r.txHash).to.not.equal(txHash);
        const newTx = await ethers.provider.getTransaction(r.txHash);
        expect(newTx.nonce).to.equal(oldTx.nonce);
        expect(newTx.data).to.equal(oldTx.data);
        expect(newTx.gasLimit).to.equal(oldTx.gasLimit);
        expect((newTx.maxFeePerGas ?? newTx.gasPrice) > (oldTx.maxFeePerGas ?? oldTx.gasPrice)).to.equal(true); // legacy fees under coverage
        await network.provider.send("evm_mine", []);
        expect(await ethers.provider.getTransactionReceipt(txHash)).to.equal(null);
        expect((await ethers.provider.getTransactionReceipt(r.txHash)).status).to.equal(1);
        expect(await escrow.dealCount()).to.equal(1n);
        h = await relay.health({ stuckAfterMs: 0 });
        expect(h).to.include({ pending: 0, stuck: false });
        expect(await relay.speedUp({ minAgeMs: 0 })).to.deep.equal([]);
      } finally {
        await network.provider.send("evm_setAutomine", [true]);
      }
      const lines = fs.readFileSync(path.join(dir, "relay.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
      expect(lines.map((l) => l.result)).to.deep.equal(["sent", "replaced"]);
    });

    it("the ledger file has one line for everything relayed and everything refused", async () => {
      const { id } = await openSigned(order());
      await code(relay.send({ to: escrow.target, data: await actData(payer, id, Act.Release) }, { userId: "u-payee" }));
      const lines = fs.readFileSync(path.join(dir, "relay.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
      expect(lines.map((l) => l.result)).to.deep.equal(["sent", "refused"]);
      expect(lines[0]).to.include({ kind: "open", userId: "u-payer" });
      expect(lines[1]).to.include({ code: "not_owner", userId: "u-payee" });
    });
  });

  describe("Watcher", () => {
    it("mirrors events, never the same event twice; deleting the file and reading again gives the same state", async () => {
      const { id } = await openSigned(order());
      await relay.send({ to: escrow.target, data: await actData(payee, id, Act.Deliver, 7n) }, { userId: "u-payee" });
      expect(await watcher.poll()).to.be.greaterThan(0);
      expect(await watcher.poll()).to.equal(0);
      const before = JSON.stringify(watcher.state.deals);
      expect(watcher.state.deals[String(id)].status).to.equal("delivered");
      await watcher.rebuild();
      expect(JSON.stringify(watcher.state.deals)).to.equal(before);
      // a rebuilt watcher (restart) starts from the file in the same state
      const again = createWatcher({ reader, provider: ethers.provider, statePath: path.join(dir, "state.json"), relay, notify: async () => true });
      expect(JSON.stringify(again.state.deals)).to.equal(before);
    });

    it("reminds the payer 3 days and 1 day before the review deadline, and settles after it only when both reminders were delivered", async () => {
      const { id } = await openSigned(order());
      await relay.send({ to: escrow.target, data: await actData(payee, id, Act.Deliver, 7n) }, { userId: "u-payee" });
      await watcher.poll();
      const end = watcher.state.deals[String(id)].reviewEndsAt;
      expect((await watcher.tick(end - 4 * DAY)).notices).to.deep.equal([]);
      expect((await watcher.tick(end - 3 * DAY)).notices.length).to.equal(1);
      expect((await watcher.tick(end - 3 * DAY)).notices.length).to.equal(0); // the same reminder is never sent twice
      expect((await watcher.tick(end - DAY)).notices.length).to.equal(1);
      expect(notices.every((n) => n.to === "payer" && n.kind === "review")).to.equal(true);
      await time.increaseTo(end);
      const r = await watcher.tick(end);
      expect(r.released).to.deep.equal([String(id)]);
      expect(await token.balanceOf(payee.address)).to.equal(yen(9500));
      await watcher.poll();
      expect(watcher.state.deals[String(id)].status).to.equal("closed");
    });

    it("a deal whose reminders failed is not settled at the deadline (it waits); the payee can still settle directly", async () => {
      const failing = createWatcher({ reader, provider: ethers.provider, statePath: path.join(dir, "s2.json"), relay, fromBlock: 0, notify: async () => false });
      const { id } = await openSigned(order());
      await relay.send({ to: escrow.target, data: await actData(payee, id, Act.Deliver, 7n) }, { userId: "u-payee" });
      await failing.poll();
      const end = failing.state.deals[String(id)].reviewEndsAt;
      await time.increaseTo(end + 1);
      const r = await failing.tick(end + 1);
      expect(r.released).to.deep.equal([]);
      expect(r.waiting).to.deep.equal([String(id)]);
      expect((await failing.check()).map((a) => a.code)).to.include("notice_failed");
      await escrow.connect(payee).releaseAfterReview(id);
      expect(await token.balanceOf(payee.address)).to.equal(yen(9500));
    });

    it("reminds the payee 3 days and 1 day before the delivery deadline", async () => {
      const { id } = await openSigned(order());
      await watcher.poll();
      const by = watcher.state.deals[String(id)].deliverBy;
      await watcher.tick(by - 3 * DAY);
      await watcher.tick(by - DAY);
      expect(notices.map((n) => [n.to, n.kind, n.daysBefore])).to.deep.equal([["payee", "deliver", 3], ["payee", "deliver", 1]]);
    });

    it("books: no alert when they balance; a stray unit is detected; a low relayer balance raises an alert", async () => {
      const { id } = await openSigned(order());
      await relay.send({ to: escrow.target, data: await actData(payer, id, Act.Release) }, { userId: "u-payer" });
      await watcher.poll();
      expect(await watcher.check()).to.deep.equal([]);
      await token.mint(escrow.target, yen(1));
      expect((await watcher.check()).map((a) => a.code)).to.include("books_mismatch");
      await network.provider.send("hardhat_setBalance", [relayerSigner.address, "0x1"]);
      expect((await watcher.check()).map((a) => a.code)).to.include("relayer_low");
    });
  });
});
