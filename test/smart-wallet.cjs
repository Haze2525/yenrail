// Smart-contract wallets (ERC-1271) as parties, and a hostile token that calls back into the escrow.
const { expect } = require("chai");
const { ethers } = require("hardhat");
const { time } = require("@nomicfoundation/hardhat-network-helpers");
const { DAY, Act, Status, OFFER_TYPES, ACTION_TYPES, terms } = require("./helpers.cjs");

const usd = (n) => ethers.parseUnits(String(n), 6);
const PAYMENT_TYPES = { Payment: [{ name: "offer", type: "bytes32" }, { name: "deadline", type: "uint256" }] };

describe("Smart-contract wallets (ERC-1271)", () => {
  let token, escrow, payer, payee, platform, relayer, attacker, wallet;

  const dom = () => ({ name: "ServiceEscrow", version: "1", chainId: 31337, verifyingContract: escrow.target });
  /** Build openWithAllowance args. payerAddr / payeeAddr are the parties; the *Key signers produce the signatures. */
  async function sign({ payerAddr, payeeAddr, payerKey, payeeKey, over = {} }) {
    const now = await time.latest();
    const t = terms({ payee: payeeAddr, feeRecipient: platform.address, amount: usd(100), fee: usd(5), ...over });
    const offer = { payer: payerAddr, terms: t, offerDeadline: now + 14 * DAY };
    const offerSig = await payeeKey.signTypedData(dom(), OFFER_TYPES, offer);
    const digest = ethers.TypedDataEncoder.hash(dom(), OFFER_TYPES, offer);
    const payDeadline = now + 3 * DAY;
    const paySig = await payerKey.signTypedData(dom(), PAYMENT_TYPES, { offer: digest, deadline: payDeadline });
    return [payerAddr, t, offer.offerDeadline, offerSig, payDeadline, paySig];
  }
  async function act(actorAddr, key, id, a, arg = 0n) {
    const nonce = await escrow.nonces(id, actorAddr);
    const deadline = (await time.latest()) + DAY;
    const sig = await key.signTypedData(dom(), ACTION_TYPES, { id, act: a, arg, actor: actorAddr, nonce, deadline });
    return [id, a, arg, actorAddr, nonce, deadline, sig];
  }

  beforeEach(async () => {
    [payer, payee, platform, relayer, attacker] = await ethers.getSigners();
    token = await (await ethers.getContractFactory("MockPlainToken")).deploy();
    escrow = await (await ethers.getContractFactory("ServiceEscrow")).deploy(token.target, usd(10000), ethers.ZeroAddress, 0);
    wallet = await (await ethers.getContractFactory("MockSmartWallet")).deploy(payee.address); // owned by the payee's key
    await token.mint(payer.address, usd(1000));
    await token.connect(payer).approve(escrow.target, ethers.MaxUint256);
  });

  it("a wallet contract can be the payee: its owner signs the offer and the actions, the wallet gets paid", async () => {
    await escrow.connect(relayer).openWithAllowance(...(await sign({ payerAddr: payer.address, payeeAddr: wallet.target, payerKey: payer, payeeKey: payee })));
    expect((await escrow.getDeal(1)).payee).to.equal(wallet.target);
    await escrow.connect(relayer).actBySig(...(await act(wallet.target, payee, 1n, Act.Deliver, 7n)));
    await escrow.connect(relayer).actBySig(...(await act(payer.address, payer, 1n, Act.Release)));
    expect(await token.balanceOf(wallet.target)).to.equal(usd(95));
    expect(await token.balanceOf(payee.address)).to.equal(0n);
  });

  it("a wallet contract can be the payer: it approves once, then its owner's signature pays", async () => {
    const payerWallet = await (await ethers.getContractFactory("MockSmartWallet")).deploy(payer.address);
    await token.mint(payerWallet.target, usd(500));
    await payerWallet.connect(payer).exec(token.target, token.interface.encodeFunctionData("approve", [escrow.target, ethers.MaxUint256]));
    await escrow.connect(relayer).openWithAllowance(...(await sign({ payerAddr: payerWallet.target, payeeAddr: payee.address, payerKey: payer, payeeKey: payee })));
    expect(await token.balanceOf(payerWallet.target)).to.equal(usd(400));
    // the wallet (as payer) cancels nothing here; it rejects by signature like any other party
    await escrow.connect(relayer).actBySig(...(await act(payee.address, payee, 1n, Act.Deliver, 7n)));
    await escrow.connect(relayer).actBySig(...(await act(payerWallet.target, payer, 1n, Act.Release)));
    expect(await token.balanceOf(payee.address)).to.equal(usd(95));
  });

  it("a signature the wallet does not accept is rejected (wrong key, wrong magic value, no ERC-1271 at all)", async () => {
    const good = await sign({ payerAddr: payer.address, payeeAddr: wallet.target, payerKey: payer, payeeKey: payee });
    const forged = await sign({ payerAddr: payer.address, payeeAddr: wallet.target, payerKey: payer, payeeKey: attacker });
    await expect(escrow.connect(relayer).openWithAllowance(...forged)).to.be.revertedWithCustomError(escrow, "BadSignature");
    await wallet.setBroken(true);
    await expect(escrow.connect(relayer).openWithAllowance(...good)).to.be.revertedWithCustomError(escrow, "BadSignature");
    await wallet.setBroken(false);
    // a contract with no isValidSignature (the token) named as payee: rejected, not a raw revert
    const noWallet = await sign({ payerAddr: payer.address, payeeAddr: token.target, payerKey: payer, payeeKey: payee });
    await expect(escrow.connect(relayer).openWithAllowance(...noWallet)).to.be.revertedWithCustomError(escrow, "BadSignature");
    await escrow.connect(relayer).openWithAllowance(...good);
    // an action signed by the wrong key, or by the owner but naming the owner's own address as actor
    await expect(escrow.connect(relayer).actBySig(...(await act(wallet.target, attacker, 1n, Act.Deliver, 7n)))).to.be.revertedWithCustomError(escrow, "BadSignature");
    const asOwner = await act(payee.address, payee, 1n, Act.Deliver, 7n);
    await expect(escrow.connect(relayer).actBySig(...asOwner)).to.be.revertedWithCustomError(escrow, "NotPayee");
    // the actor in the call must be the actor in the signature
    const swapped = await act(wallet.target, payee, 1n, Act.Deliver, 7n);
    swapped[3] = payee.address;
    await expect(escrow.connect(relayer).actBySig(...swapped)).to.be.revertedWithCustomError(escrow, "BadSignature");
    expect((await escrow.getDeal(1)).status).to.equal(Status.Funded);
  });

  it("a wallet signature cannot be replayed (nonce is per deal and per actor)", async () => {
    await escrow.connect(relayer).openWithAllowance(...(await sign({ payerAddr: payer.address, payeeAddr: wallet.target, payerKey: payer, payeeKey: payee })));
    const propose = await act(wallet.target, payee, 1n, Act.ProposeSplit, usd(50));
    await escrow.connect(relayer).actBySig(...propose);
    await expect(escrow.connect(attacker).actBySig(...propose)).to.be.revertedWithCustomError(escrow, "BadNonce");
  });
});

describe("Hostile token (reentrancy)", () => {
  let token, escrow, payer, payee, platform, stranger;
  const amt = ethers.parseUnits("100", 18);

  beforeEach(async () => {
    [payer, payee, platform, stranger] = await ethers.getSigners();
    token = await (await ethers.getContractFactory("MockReentrantToken")).deploy();
    escrow = await (await ethers.getContractFactory("ServiceEscrow")).deploy(token.target, ethers.parseUnits("1000000", 18), ethers.ZeroAddress, 0);
    await token.mint(payer.address, amt * 10n);
    await token.connect(payer).approve(escrow.target, ethers.MaxUint256);
  });
  const open = async () => {
    await escrow.connect(payer).open(terms({ payee: payee.address, feeRecipient: platform.address, amount: amt, fee: amt / 20n }));
    const id = await escrow.dealCount();
    await escrow.connect(payee).accept(id);
    await escrow.connect(payee).markDelivered(id, ethers.id("x"));
    return id;
  };

  it("a token that calls back into the escrow during a payout cannot enter any state-changing function", async () => {
    const a = await open();
    const b = await open(); // a second open deal the hostile token will try to drain
    const reentries = [
      escrow.interface.encodeFunctionData("releaseAfterReview", [b]),
      escrow.interface.encodeFunctionData("pushPayout", [payee.address]),
      escrow.interface.encodeFunctionData("pushFees", [platform.address]),
      escrow.interface.encodeFunctionData("refund", [b]),
      escrow.interface.encodeFunctionData("open", [terms({ payee: payee.address, feeRecipient: platform.address, amount: 1n, fee: 0n })]),
      escrow.interface.encodeFunctionData("voidPayment", [ethers.ZeroHash]),
    ];
    let id = a;
    for (const data of reentries) {
      await token.setHook(escrow.target, data, false);
      await escrow.connect(payer).release(id);
      expect(await token.hookCalls(), "the hook ran").to.be.greaterThan(0n);
      expect(await token.hookSuccesses(), "a reentrant call got in").to.equal(0n);
      id = await open(); // next round needs a fresh delivered deal
    }
    // every released deal paid exactly once; the untouched deals are still open
    expect((await escrow.getDeal(b)).status).to.equal(Status.Delivered);
    expect(await token.balanceOf(payee.address)).to.equal((amt - amt / 20n) * BigInt(reentries.length));
  });

  it("a token that reverts during a payout only defers that payout; books still add up", async () => {
    const id = await open();
    await token.setHook(escrow.target, "0x", true);
    await escrow.connect(payer).release(id);
    expect((await escrow.getDeal(id)).status).to.equal(Status.Closed);
    expect(await escrow.payoutsOwed(payee.address)).to.equal(amt - amt / 20n);
    expect(await token.balanceOf(escrow.target)).to.equal(amt);
    await expect(escrow.connect(stranger).pushPayout(payee.address)).to.be.reverted; // still hostile: nothing moves, nothing is lost
    await token.setHook(ethers.ZeroAddress, "0x", false);
    await escrow.connect(stranger).pushPayout(payee.address);
    await escrow.connect(stranger).pushFees(platform.address);
    expect(await token.balanceOf(escrow.target)).to.equal(0n);
    expect(await token.balanceOf(payee.address)).to.equal(amt - amt / 20n);
  });
});
