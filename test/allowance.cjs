// The entry point for any ERC-20 (openWithAllowance), the per-token factory, and the SDK and relayer support for both.
// The token here has 6 decimals and no EIP-3009.
const { expect } = require("chai");
const { ethers, network } = require("hardhat");
const { time } = require("@nomicfoundation/hardhat-network-helpers");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const Yenrail = require("../sdk/yenrail.js");
const { createRelay } = require("../server/relay.cjs");
const { createWatcher } = require("../server/watcher.cjs");
const { DAY, Act, Status, OFFER_TYPES, vrs, terms, signAct } = require("./helpers.cjs");

const usd = (n) => ethers.parseUnits(String(n), 6);
const PAYMENT_TYPES = { Payment: [{ name: "offer", type: "bytes32" }, { name: "deadline", type: "uint256" }] };
const PERMIT_TYPES = { Permit: [{ name: "owner", type: "address" }, { name: "spender", type: "address" }, { name: "value", type: "uint256" }, { name: "nonce", type: "uint256" }, { name: "deadline", type: "uint256" }] };

describe("Allowance path and the per-token factory", () => {
  let token, escrow, factory, payer, payee, platform, relayer, attacker;

  const dom = (e = escrow) => ({ name: "ServiceEscrow", version: "1", chainId: 31337, verifyingContract: e.target });
  const t0 = (over = {}) => terms({ payee: payee.address, feeRecipient: platform.address, amount: usd(100), fee: usd(5), ...over });
  /** Sign the payee's offer and the payer's payment. */
  async function sign(t, { e = escrow, paySigner = payer, payDeadline, offerDeadline } = {}) {
    const now = await time.latest();
    offerDeadline ??= now + 14 * DAY;
    payDeadline ??= now + 3 * DAY;
    const offer = { payer: payer.address, terms: t, offerDeadline };
    const offerSig = await payee.signTypedData(dom(e), OFFER_TYPES, offer);
    const digest = ethers.TypedDataEncoder.hash(dom(e), OFFER_TYPES, offer);
    const paySig = await paySigner.signTypedData(dom(e), PAYMENT_TYPES, { offer: digest, deadline: payDeadline });
    return { args: [payer.address, t, offerDeadline, offerSig, payDeadline, paySig], digest, payDeadline };
  }

  beforeEach(async () => {
    [payer, payee, platform, relayer, attacker] = await ethers.getSigners();
    await network.provider.send("hardhat_setBalance", [relayer.address, "0x3635C9ADC5DEA00000"]);
    token = await (await ethers.getContractFactory("MockPlainToken")).deploy();
    factory = await (await ethers.getContractFactory("EscrowFactory")).deploy();
    await factory.create(token.target, usd(10000), ethers.ZeroAddress, 0);
    escrow = await ethers.getContractAt("ServiceEscrow", await factory.addressOf(token.target, usd(10000), ethers.ZeroAddress, 0));
    await token.mint(payer.address, usd(100000));
  });

  describe("Factory", () => {
    it("deploys at the predicted address with the token and cap set; holds no authority", async () => {
      expect(await escrow.token()).to.equal(token.target);
      expect(await escrow.maxAmount()).to.equal(usd(10000));
      expect((await ethers.provider.getCode(escrow.target)).length).to.be.greaterThan(2);
    });
    it("the same token and cap cannot be created twice; another token or cap gives another address", async () => {
      await expect(factory.create(token.target, usd(10000), ethers.ZeroAddress, 0)).to.be.revertedWithCustomError(factory, "AlreadyCreated");
      const other = await (await ethers.getContractFactory("MockPlainToken")).deploy();
      const a = await factory.addressOf(token.target, usd(10000), ethers.ZeroAddress, 0);
      expect(await factory.addressOf(other.target, usd(10000), ethers.ZeroAddress, 0)).to.not.equal(a);
      expect(await factory.addressOf(token.target, usd(20000), ethers.ZeroAddress, 0)).to.not.equal(a);
      await expect(factory.create(token.target, usd(20000), ethers.ZeroAddress, 0)).to.emit(factory, "Created");
    });
    it("a zero token address or a zero cap cannot be created", async () => {
      await expect(factory.create(ethers.ZeroAddress, usd(1), ethers.ZeroAddress, 0)).to.be.reverted;
      await expect(factory.create(token.target, 0, ethers.ZeroAddress, 0)).to.be.reverted;
    });
  });

  describe("Opening with an allowance and a payment signature", () => {
    beforeEach(async () => {
      await token.connect(payer).approve(escrow.target, ethers.MaxUint256);
    });

    it("a relayer submits it and the deal starts as funded; it runs through to release and the amounts match exactly", async () => {
      const t = t0();
      const s = await sign(t);
      await expect(escrow.connect(relayer).openWithAllowance(...s.args)).to.emit(escrow, "Opened");
      const d = await escrow.getDeal(1);
      expect(d.status).to.equal(Status.Funded);
      expect(d.payer).to.equal(payer.address);
      expect(await token.balanceOf(escrow.target)).to.equal(usd(100));
      await escrow.connect(relayer).actBySig(...(await signAct({ escrow, token, signer: payee, id: 1n, act: Act.Deliver, arg: 1n })));
      await escrow.connect(relayer).actBySig(...(await signAct({ escrow, token, signer: payer, id: 1n, act: Act.Release })));
      expect(await token.balanceOf(payee.address)).to.equal(usd(95));
      await escrow.pushFees(platform.address);
      expect(await token.balanceOf(platform.address)).to.equal(usd(5));
      expect(await token.balanceOf(escrow.target)).to.equal(0n);
    });

    it("a standing allowance cannot be drawn without the payer's signature (someone else's signature, or one for other terms)", async () => {
      const t = t0();
      const forged = await sign(t, { paySigner: attacker });
      await expect(escrow.connect(attacker).openWithAllowance(...forged.args)).to.be.revertedWithCustomError(escrow, "BadSignature");
      // rewrite only the amount or the payee of terms the payer signed
      const s = await sign(t);
      for (const over of [{ amount: usd(9000) }, { payee: attacker.address }, { fee: usd(100) }, { feeRecipient: attacker.address }, { reviewPeriod: 1 * DAY }]) {
        const args = [...s.args];
        args[1] = { ...t, ...over };
        await expect(escrow.connect(attacker).openWithAllowance(...args)).to.be.reverted;
      }
      const args = [...s.args];
      args[0] = attacker.address; // swap the payer
      await expect(escrow.connect(attacker).openWithAllowance(...args)).to.be.reverted;
      expect(await token.balanceOf(payer.address)).to.equal(usd(100000));
    });

    it("it cannot open without the payee's offer signature", async () => {
      const t = t0();
      const s = await sign(t);
      const args = [...s.args];
      args[3] = await attacker.signTypedData(dom(), OFFER_TYPES, { payer: payer.address, terms: t, offerDeadline: args[2] });
      await expect(escrow.connect(relayer).openWithAllowance(...args)).to.be.revertedWithCustomError(escrow, "BadSignature");
    });

    it("deadlines: passes exactly at the deadline, fails one second later (payment signature and offer signature)", async () => {
      const now = await time.latest();
      const a = await sign(t0(), { payDeadline: now + 100 });
      await time.setNextBlockTimestamp(now + 100);
      await escrow.connect(relayer).openWithAllowance(...a.args);
      const b = await sign(t0(), { payDeadline: now + 200 });
      await time.setNextBlockTimestamp(now + 201);
      await expect(escrow.connect(relayer).openWithAllowance(...b.args)).to.be.revertedWithCustomError(escrow, "Expired");
      const c = await sign(t0(), { offerDeadline: now + 300, payDeadline: now + 9999 });
      await time.setNextBlockTimestamp(now + 301);
      await expect(escrow.connect(relayer).openWithAllowance(...c.args)).to.be.revertedWithCustomError(escrow, "Expired");
    });

    it("the same signatures cannot open twice", async () => {
      const s = await sign(t0());
      await escrow.connect(relayer).openWithAllowance(...s.args);
      await expect(escrow.connect(relayer).openWithAllowance(...s.args)).to.be.revertedWithCustomError(escrow, "AlreadyUsed");
      expect(await token.balanceOf(escrow.target)).to.equal(usd(100));
    });

    it("the payer can void an unused payment signature; nobody else can", async () => {
      const s = await sign(t0());
      await escrow.connect(attacker).voidPayment(s.digest); // someone else voiding has no effect on the payer's signature
      expect(await escrow.paymentVoided(payer.address, s.digest)).to.equal(false);
      await expect(escrow.connect(payer).voidPayment(s.digest)).to.emit(escrow, "PaymentVoided");
      await expect(escrow.connect(relayer).openWithAllowance(...s.args)).to.be.revertedWithCustomError(escrow, "AlreadyUsed");
    });

    it("a signature for another escrow (same token, another cap) cannot be used", async () => {
      await factory.create(token.target, usd(20000), ethers.ZeroAddress, 0);
      const other = await ethers.getContractAt("ServiceEscrow", await factory.addressOf(token.target, usd(20000), ethers.ZeroAddress, 0));
      await token.connect(payer).approve(other.target, ethers.MaxUint256);
      const s = await sign(t0());
      await expect(other.connect(attacker).openWithAllowance(...s.args)).to.be.revertedWithCustomError(other, "BadSignature");
    });

    it("amounts over the cap and self-dealing fail", async () => {
      await expect(escrow.connect(relayer).openWithAllowance(...(await sign(t0({ amount: usd(10001) }))).args)).to.be.revertedWithCustomError(escrow, "BadParams");
      await expect(escrow.connect(relayer).openWithAllowance(...(await sign(t0({ payee: payer.address }))).args)).to.be.reverted;
    });
  });

  it("it cannot open without an allowance; with a relayed permit the payer pays no gas at all", async () => {
    const s = await sign(t0());
    await expect(escrow.connect(relayer).openWithAllowance(...s.args)).to.be.reverted;
    const deadline = (await time.latest()) + DAY;
    const p = vrs(await payer.signTypedData({ name: "Plain USD", version: "1", chainId: 31337, verifyingContract: token.target }, PERMIT_TYPES,
      { owner: payer.address, spender: escrow.target, value: usd(100), nonce: await token.nonces(payer.address), deadline }));
    const before = await ethers.provider.getBalance(payer.address);
    await token.connect(relayer).permit(payer.address, escrow.target, usd(100), deadline, p.v, p.r, p.s);
    await escrow.connect(relayer).openWithAllowance(...s.args);
    expect(await ethers.provider.getBalance(payer.address)).to.equal(before); // the payer never sent a transaction
    expect(await token.allowance(payer.address, escrow.target)).to.equal(0n);
  });

  it("a fee-on-transfer token is refused on this path too", async () => {
    const burn = await (await ethers.getContractFactory("MockToken")).deploy();
    await factory.create(burn.target, ethers.parseUnits("1000000", 18), ethers.ZeroAddress, 0);
    const e = await ethers.getContractAt("ServiceEscrow", await factory.addressOf(burn.target, ethers.parseUnits("1000000", 18), ethers.ZeroAddress, 0));
    await burn.mint(payer.address, ethers.parseUnits("1000", 18));
    await burn.connect(payer).approve(e.target, ethers.MaxUint256);
    await burn.setBurnBps(100);
    const s = await sign(t0({ amount: ethers.parseUnits("100", 18), fee: 0n }), { e });
    await expect(e.connect(relayer).openWithAllowance(...s.args)).to.be.revertedWithCustomError(e, "UnsupportedToken");
  });

  describe("SDK, relayer and watcher with a 6-decimal token", () => {
    let dir, relay, watcher, orders, wallets, fromBlock;
    const sdk = (signer, over = {}) =>
      Yenrail({ contract: escrow.target, token: token.target, tokenName: "Plain USD", tokenVersion: "1", payMethod: "allowance", chainId: 31337, provider: network.provider,
        account: signer && signer.address, fromBlock, pollMs: 5, relay: (tx) => relay.send(tx, { userId: over.userId ?? (signer === payer ? "u-payer" : "u-payee") }), ...over });
    const input = (over = {}) => ({ orderId: "order-" + Math.random(), payee: payee.address, amount: "12.5", fee: "0.5", feeRecipient: platform.address, deliverInDays: 14, reviewDays: 7, revisionDays: 5, rejects: 1, ...over });
    const code = async (p) => {
      try {
        await p;
      } catch (e) {
        return e.code;
      }
      return "no_error";
    };

    beforeEach(async () => {
      dir = fs.mkdtempSync(path.join(os.tmpdir(), "escrow-allow-"));
      orders = new Set();
      wallets = { "u-payer": payer.address, "u-payee": payee.address, "u-attacker": attacker.address };
      fromBlock = await ethers.provider.getBlockNumber();
      relay = createRelay({
        signer: relayer, escrow: escrow.target, token: token.target, decimals: 6, wallets: (u) => wallets[u] || null,
        expectedOffer: async (userId, payerAddr, t) => (orders.has(t.ref) ? t : null), ledgerPath: path.join(dir, "relay.jsonl"),
      });
      const reader = Yenrail({ contract: escrow.target, token: token.target, chainId: 31337, provider: network.provider, fromBlock });
      watcher = createWatcher({ reader, provider: ethers.provider, statePath: path.join(dir, "state.json"), relay, notify: async () => true, fromBlock, decimals: 6 });
    });

    it("token with permit: the payer only signs (permit + payment), and amounts read correctly with 6 decimals", async () => {
      const asPayee = sdk(payee);
      const asPayer = sdk(payer, { permit: true });
      const offer = await asPayee.signOffer({ payer: payer.address, terms: input() });
      orders.add(offer.terms.ref);
      const steps = [];
      const before = await ethers.provider.getBalance(payer.address);
      const { dealId } = await asPayer.checkout(offer, { onStep: (s) => steps.push(s) });
      expect(steps).to.deep.equal(["permit", "sign", "open", "done"]);
      expect(await ethers.provider.getBalance(payer.address)).to.equal(before);
      const d = await asPayer.getDeal(dealId);
      expect(d.amount).to.equal("12.5");
      expect(d.fee).to.equal("0.5");
      expect(await token.balanceOf(escrow.target)).to.equal(usd(12.5));
      // the second deal reuses the allowance: one payment signature
      const offer2 = await asPayee.signOffer({ payer: payer.address, terms: input() });
      orders.add(offer2.terms.ref);
      const steps2 = [];
      await asPayer.checkout(offer2, { onStep: (s) => steps2.push(s) });
      expect(steps2).to.deep.equal(["sign", "open", "done"]);
      // the watcher counts in 6 decimals and the books balance
      await watcher.poll();
      expect(watcher.openTotal()).to.equal(usd(25));
      expect(await watcher.check()).to.deep.equal([]);
    });

    it("token without permit: one approval transaction, once, then signatures only; the payer can cancel a reserved payment", async () => {
      const asPayee = sdk(payee);
      const asPayer = sdk(payer);
      const offer = await asPayee.signOffer({ payer: payer.address, terms: input() });
      orders.add(offer.terms.ref);
      const steps = [];
      await asPayer.checkout(offer, { onStep: (s) => steps.push(s), approveExact: true });
      expect(steps).to.deep.equal(["approve", "sign", "open", "done"]);
      expect(await token.allowance(payer.address, escrow.target)).to.equal(0n);

      const offer2 = await asPayee.signOffer({ payer: payer.address, terms: input() });
      orders.add(offer2.terms.ref);
      const payment = await asPayer.signPayment(offer2);
      await token.connect(payer).approve(escrow.target, ethers.MaxUint256);
      await asPayer.cancelPayment(payment);
      expect(await code(asPayer.submitPayment(payment))).to.not.equal("no_error");
      expect(await escrow.dealCount()).to.equal(1n);
    });

    it("relayer: refuses a payment with no order, a permit for another spender, and someone else's permit", async () => {
      const asPayee = sdk(payee);
      const asPayer = sdk(payer);
      await token.connect(payer).approve(escrow.target, ethers.MaxUint256);
      const offer = await asPayee.signOffer({ payer: payer.address, terms: input() });
      expect(await code(asPayer.checkout(offer))).to.equal("no_order"); // no such order on the server
      const deadline = (await time.latest()) + DAY;
      const mk = async (signer, spender) => {
        const p = vrs(await signer.signTypedData({ name: "Plain USD", version: "1", chainId: 31337, verifyingContract: token.target }, PERMIT_TYPES,
          { owner: signer.address, spender, value: usd(1), nonce: await token.nonces(signer.address), deadline }));
        return token.interface.encodeFunctionData("permit", [signer.address, spender, usd(1), deadline, p.v, p.r, p.s]);
      };
      expect(await code(relay.send({ to: token.target, data: await mk(payer, attacker.address) }, { userId: "u-payer" }))).to.equal("not_allowed");
      expect(await code(relay.send({ to: token.target, data: await mk(payer, escrow.target) }, { userId: "u-attacker" }))).to.equal("not_owner");
      expect(await code(relay.send({ to: token.target, data: token.interface.encodeFunctionData("approve", [attacker.address, 1n]) }, { userId: "u-payer" }))).to.equal("not_allowed");
    });

    it("returns the config of a known token; for an unknown token it says to pass the config yourself", () => {
      const c = Yenrail.token(137, "USDC");
      expect(c).to.include({ chainId: 137, decimals: 6, tokenName: "USD Coin", tokenVersion: "2", payMethod: "eip3009" });
      expect(() => Yenrail.token(137, "DOGE")).to.throw(/Unknown token/);
      // English is the default; locale switches messages to Japanese (codes do not change)
      Yenrail.locale = "ja";
      try {
        expect(() => Yenrail.token(137, "DOGE")).to.throw(/知らない通貨/);
        expect(() => Yenrail({})).to.throw(Yenrail.EscrowError).with.property("code", "bad_config");
      } finally {
        Yenrail.locale = "en";
      }
      expect(() => Yenrail({ contract: escrow.target, token: token.target, payMethod: "x" })).to.throw(/payMethod/);
    });
  });
});
