// Direct payment: no escrow contract. The payer signs the token's own EIP-3009 transfers to the payee and to the
// platform (fee). Nothing is held by any contract of ours.
const { expect } = require("chai");
const { ethers, network } = require("hardhat");
const { time } = require("@nomicfoundation/hardhat-network-helpers");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const Yenrail = require("../sdk/yenrail.js");
const { createRelay } = require("../server/relay.cjs");
const { yen, AUTH, vrs, deploy } = require("./helpers.cjs");

describe("Direct payment (no escrow)", () => {
  let token, escrow, payer, payee, platform, relayerSigner, attacker, dir, relay, orders, wallets, sanctioned, eligibleSet;
  const low = (a) => a.toLowerCase();
  const code = async (p) => {
    try {
      await p;
    } catch (e) {
      return e.code;
    }
    return "no_error";
  };
  const sdk = (signer, userId) =>
    Yenrail({ contract: escrow.target, token: token.target, chainId: 31337, provider: network.provider, account: signer && signer.address, pollMs: 5,
      relay: (tx) => relay.send(tx, { userId: userId ?? (signer === payer ? "u-payer" : "u-other") }) });
  /** An order on the server: the two transfers it expects. */
  const order = (orderId, amount = "10000", fee = "500") => {
    const ref = Yenrail.refOf(orderId);
    orders.set(ref, { payer: payer.address, payee: payee.address, toPayee: yen(amount) - yen(fee), fee: yen(fee) });
    return { orderId, payee: payee.address, amount, fee, feeRecipient: platform.address };
  };

  beforeEach(async () => {
    [payer, payee, platform, relayerSigner, attacker] = await ethers.getSigners();
    await network.provider.send("hardhat_setBalance", [relayerSigner.address, "0x3635C9ADC5DEA00000"]);
    ({ token, escrow } = await deploy());
    await token.mint(payer.address, yen(100000));
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "escrow-direct-"));
    orders = new Map();
    wallets = { "u-payer": payer.address, "u-attacker": attacker.address };
    sanctioned = new Set();
    eligibleSet = new Set([low(payer.address), low(payee.address)]);
    relay = createRelay({
      signer: relayerSigner,
      escrow: escrow.target,
      token: token.target,
      wallets: (u) => wallets[u] || null,
      expectedOffer: async () => null,
      // the server matches each signed transfer against its orders: who pays whom, and exactly how much
      expectedTransfer: async (userId, t) => {
        for (const o of orders.values()) {
          if (low(t.from) !== low(o.payer)) continue;
          if (low(t.to) === low(o.payee) && t.value === o.toPayee) return { role: "payee" };
          if (low(t.to) === low(platform.address) && t.value === o.fee) return { role: "fee" };
        }
        return null;
      },
      sanctions: async (a) => sanctioned.has(low(a)),
      eligible: async (a) => eligibleSet.has(low(a)),
      ledgerPath: path.join(dir, "relay.jsonl"),
    });
  });
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

  it("the payer signs, the payee and the platform are paid at once, and no contract of ours ever holds the money", async () => {
    const pay = sdk(payer);
    const gasBefore = await ethers.provider.getBalance(payer.address);
    const steps = [];
    const { txHashes } = await pay.payDirect(order("order-1"), { onStep: (s) => steps.push(s) });
    expect(steps).to.deep.equal(["sign", "send", "done"]);
    expect(txHashes).to.have.length(2);
    expect(await token.balanceOf(payee.address)).to.equal(yen(9500));
    expect(await token.balanceOf(platform.address)).to.equal(yen(500));
    expect(await token.balanceOf(payer.address)).to.equal(yen(90000));
    expect(await token.balanceOf(escrow.target)).to.equal(0n);
    expect(await token.balanceOf(relayerSigner.address)).to.equal(0n);
    expect(await ethers.provider.getBalance(payer.address)).to.equal(gasBefore); // no gas for the payer
    // the server confirms it from the token's own events
    const reader = sdk(null);
    const v = await reader.verifyDirect({ txHashes, payer: payer.address, payee: payee.address, amount: "10000", fee: "500", feeRecipient: platform.address });
    expect(v).to.deep.equal({ ok: true, problems: [] });
  });

  it("a payment without a fee is a single signature and a single transfer", async () => {
    const pay = sdk(payer);
    const { txHashes } = await pay.payDirect(order("order-nofee", "3000", "0"));
    expect(txHashes).to.have.length(1);
    expect(await token.balanceOf(payee.address)).to.equal(yen(3000));
  });

  it("verifyDirect is not fooled: wrong amount, wrong payee, a hash counted twice, an unrelated transfer", async () => {
    const pay = sdk(payer);
    const reader = sdk(null);
    const { txHashes } = await pay.payDirect(order("order-2"));
    const base = { txHashes, payer: payer.address, payee: payee.address, amount: "10000", fee: "500", feeRecipient: platform.address };
    expect((await reader.verifyDirect({ ...base, amount: "20000" })).ok).to.equal(false);
    expect((await reader.verifyDirect({ ...base, payee: attacker.address })).ok).to.equal(false);
    expect((await reader.verifyDirect({ ...base, payer: attacker.address })).ok).to.equal(false);
    expect((await reader.verifyDirect({ ...base, txHashes: [txHashes[0]] })).ok).to.equal(false); // the fee transfer is missing
    // the same transaction listed twice must not stand in for two payments
    const twoOrders = { ...base, amount: "9500", fee: "0", txHashes: [txHashes[0], txHashes[0]] };
    expect((await reader.verifyDirect(twoOrders)).ok).to.equal(true); // one payment of 9,500: fine
    const cheat = await reader.verifyDirect({ txHashes: [txHashes[0], txHashes[0]], payer: payer.address, payee: payee.address, amount: "19000", fee: "9500", feeRecipient: payee.address });
    expect(cheat.ok).to.equal(false);
    // a plain transfer of another amount by the payer does not count
    const tx = await token.connect(payer).transfer(payee.address, yen(1));
    expect((await reader.verifyDirect({ ...base, txHashes: [tx.hash] })).ok).to.equal(false);
    expect((await reader.verifyDirect({ ...base, txHashes: ["0x" + "00".repeat(32)] })).ok).to.equal(false);
  });

  it("the relayer only carries transfers that match an order: not another amount, not another recipient, not someone else's wallet", async () => {
    const pay = sdk(payer);
    order("order-3");
    // the user signs a transfer the server knows nothing about
    expect(await code(pay.payDirect({ orderId: "order-3", payee: attacker.address, amount: "10000", fee: "500", feeRecipient: platform.address }))).to.equal("not_allowed");
    expect(await code(pay.payDirect({ orderId: "order-3", payee: payee.address, amount: "9000", fee: "500", feeRecipient: platform.address }))).to.equal("not_allowed");
    // a valid signed payment delivered under another login
    const signed = await pay.signDirect(order("order-4"));
    expect(await code(sdk(payer, "u-attacker").submitDirect(signed))).to.equal("not_owner");
    expect(await token.balanceOf(payee.address)).to.equal(0n);
    // delivered under the right login, it goes through
    await pay.submitDirect(signed);
    expect(await token.balanceOf(payee.address)).to.equal(yen(9500));
  });

  it("a signed payment cannot be replayed, altered, or used after it expires", async () => {
    const pay = sdk(payer);
    const signed = await pay.signDirect(order("order-5"));
    await pay.submitDirect(signed);
    expect(await code(pay.submitDirect(signed))).to.not.equal("no_error"); // replay
    expect(await token.balanceOf(payee.address)).to.equal(yen(9500));
    // altered: the relayer (or anyone) raises the amount or redirects it; the token rejects the signature
    const s2 = await pay.signDirect(order("order-6", "2000", "100"));
    const t = s2.transfers[0];
    const callData = (to, value) =>
      token.interface.encodeFunctionData("transferWithAuthorization", [payer.address, to, value, 0, s2.validBefore, t.nonce, t.sig.v, t.sig.r, t.sig.s]);
    await expect(attacker.sendTransaction({ to: token.target, data: callData(attacker.address, t.value) })).to.be.reverted;
    await expect(attacker.sendTransaction({ to: token.target, data: callData(payee.address, t.value * 10n) })).to.be.reverted;
    // expired
    await time.increase(31 * 60);
    expect(await code(pay.submitDirect(s2))).to.not.equal("no_error");
    expect(await token.balanceOf(payee.address)).to.equal(yen(9500));
  });

  it("sanctions and eligibility apply to direct payments too", async () => {
    const pay = sdk(payer);
    sanctioned.add(low(payee.address));
    expect(await code(pay.payDirect(order("order-7")))).to.equal("sanctioned");
    sanctioned.clear();
    eligibleSet.delete(low(payee.address));
    expect(await code(pay.payDirect(order("order-8")))).to.equal("not_eligible");
    eligibleSet.add(low(payee.address));
    eligibleSet.delete(low(payer.address));
    expect(await code(pay.payDirect(order("order-9")))).to.equal("not_eligible");
    expect(await token.balanceOf(payee.address)).to.equal(0n);
    expect(await token.balanceOf(platform.address)).to.equal(0n);
  });

  it("without a relayer the payer can send the same signed transfers from their own wallet", async () => {
    const own = Yenrail({ contract: escrow.target, token: token.target, chainId: 31337, provider: network.provider, account: payer.address, pollMs: 5 });
    await own.payDirect({ orderId: "order-10", payee: payee.address, amount: "1000", fee: "50", feeRecipient: platform.address });
    expect(await token.balanceOf(payee.address)).to.equal(yen(950));
    expect(await token.balanceOf(platform.address)).to.equal(yen(50));
    void AUTH;
    void vrs;
  });
});
