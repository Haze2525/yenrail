// The new parts against the REAL JPYC contract, on a local fork of Polygon (nothing is sent to the real network).
//   FORK_URL=<Polygon RPC> npx hardhat test test/fork-jpyc.cjs
// Skipped without FORK_URL. Test balances are minted inside the fork with the token's own minter.
const { expect } = require("chai");
const { ethers, network } = require("hardhat");
const { time } = require("@nomicfoundation/hardhat-network-helpers");
const Yenrail = require("../sdk/yenrail.js");
const { createCheckout } = require("../server/checkout.cjs");
const { createSubscriptions } = require("../server/subscriptions.cjs");
const { xpubFromPhrase, receivingWallets } = require("../server/receiving.cjs");

const JPYC = "0xE7C3D8C9a439feDe00D2600032D5dB0Be71C3c29";
const PHRASE = "test test test test test test test test test test test junk";
const MONTH = 30 * 86400;
const yen = (n) => ethers.parseUnits(String(n), 18);
const ABI = [
  "function balanceOf(address) view returns (uint256)", "function transfer(address,uint256) returns (bool)", "function allowance(address,address) view returns (uint256)", "function nonces(address) view returns (uint256)",
  "function minterAdmin() view returns (address)", "function configureMinter(address,uint256) returns (bool)", "function mint(address,uint256) returns (bool)",
  "function blocklister() view returns (address)", "function blocklist(address)", "function unBlocklist(address)",
  "function transferWithAuthorization(address,address,uint256,uint256,uint256,bytes32,uint8,bytes32,bytes32)",
];

(process.env.FORK_URL ? describe : describe.skip)("Real JPYC on a Polygon fork: one-time, subscription, sweep", function () {
  let token, splitter, subsC, buyer, fan, gas, project, other, head;
  let subStore; // one shop: its subscriptions share the store, so each gets a new address
  const mem = () => {
    const m = new Map();
    return { get: (k) => m.get(k) || null, set: (k, v) => void m.set(k, v), list: () => [...m.values()] };
  };
  const impersonate = async (a) => {
    await network.provider.request({ method: "hardhat_impersonateAccount", params: [a] });
    await network.provider.request({ method: "hardhat_setBalance", params: [a, "0x56BC75E2D63100000"] });
    return ethers.getSigner(a);
  };
  const sign = (s, t) => s.signTypedData(t.domain, t.types, t.message);

  before(async () => {
    [buyer, fan, gas, project, other] = await ethers.getSigners();
    expect(Number((await ethers.provider.getNetwork()).chainId)).to.equal(137);
    token = new ethers.Contract(JPYC, ABI, ethers.provider);
    const admin = await impersonate(await token.minterAdmin());
    await (await token.connect(admin).configureMinter(admin.address, yen(1000000))).wait();
    for (const p of [buyer, fan]) await (await token.connect(admin).mint(p.address, yen(100000))).wait();
    splitter = await (await ethers.getContractFactory("PaySplitter")).deploy();
    subsC = await (await ethers.getContractFactory("Subscriptions")).deploy();
    head = await ethers.provider.getBlockNumber();
    subStore = mem();
  });

  it("one-time: the buyer's one signature pays the order's own address and 1 JPYC to the fee recipient", async () => {
    const checkout = createCheckout({ chainId: 137, payeeKey: xpubFromPhrase(PHRASE), provider: ethers.provider, gasWallet: gas, splitter: splitter.target, fee: "1",
      feeRecipient: project.address, store: mem(), confirmations: 1, fromBlock: head, apiKey: "k".repeat(20) });
    const a = await checkout.createInvoice({ amount: "1200" });
    const b = await checkout.createInvoice({ amount: "800" });
    for (const [inv, who] of [[a, buyer], [b, fan]]) {
      const v = checkout.publicView(inv);
      const d = await Yenrail({ ...Yenrail.token(137, "JPYC"), chainId: 137, provider: network.provider, account: who.address, pollMs: 5 }).signSplit({ splitter: v.splitter, orderId: inv.id, payee: v.payee, amount: v.amount, fee: v.fee, feeRecipient: v.feeRecipient });
      expect((await checkout.submit({ invoiceId: inv.id, payer: d.payer, validBefore: d.validBefore, sig: d.sig })).status).to.equal("paid");
    }
    expect(a.payee).to.not.equal(b.payee);
    expect(await token.balanceOf(a.payee)).to.equal(yen(1199));
    expect(await token.balanceOf(b.payee)).to.equal(yen(799));
    expect(await token.balanceOf(project.address)).to.equal(yen(2));
    const shop = await checkout.api.shop();
    expect(shop.balance).to.equal("1998");
    expect(shop.addressesUsed).to.equal(2);
  });

  it("subscription: the real permit and mandate begin it; months are collected, a month without balance is missed, a cancel stops it", async () => {
    const events = [];
    const subs = createSubscriptions({ chainId: 137, contract: subsC.target, payeeKey: xpubFromPhrase(PHRASE), provider: ethers.provider, gasWallet: gas, fee: "1",
      feeRecipient: project.address, store: subStore, confirmations: 1, onEvent: (t, s, x) => events.push(t + (x && x.period != null ? ":" + x.period : "")) });
    const s = await subs.createPlan({ amount: "500", interval: "month", periods: 6 });
    const p = await subs.prepare({ subscriptionId: s.id, payer: fan.address });
    expect(p.permit.domain.verifyingContract).to.equal(JPYC);
    const before = await token.balanceOf(fan.address);
    const active = await subs.begin({ subscriptionId: s.id, mandateSig: await sign(fan, p.mandate), permitSig: await sign(fan, p.permit) });
    expect(active.status).to.equal("active");
    expect(await token.allowance(fan.address, subsC.target)).to.equal(yen(500 * 6 - 500)); // the real permit set it; one month used
    expect(await token.balanceOf(s.payee)).to.equal(yen(499));
    await time.increase(MONTH);
    await subs.tick();
    expect(await token.balanceOf(s.payee)).to.equal(yen(998));
    // a month with no balance: tried during the grace, then missed
    const rest = await token.balanceOf(fan.address);
    await (await token.connect(fan).transfer(other.address, rest)).wait();
    await time.increase(MONTH + 4 * 86400);
    await subs.tick();
    expect((await subs.get(s.id)).missed).to.deep.equal([2]);
    await (await token.connect(other).transfer(fan.address, rest)).wait();
    // the buyer cancels with a signature; nothing more is taken
    const req = await subs.cancelRequest(s.id);
    expect((await subs.cancelBySig({ subscriptionId: s.id, by: fan.address, deadline: req.message.deadline, sig: await sign(fan, req) })).status).to.equal("cancelled");
    await time.increase(MONTH);
    await subs.tick();
    expect(await token.balanceOf(fan.address)).to.equal(before - yen(1000));
    expect(events).to.deep.equal(["subscription.begun", "subscription.collected:0", "subscription.collected:1", "subscription.missed:2", "subscription.cancelled"]);
  });

  it("subscription: a fee recipient frozen by the issuer does not stop the payment; a frozen shop address is missed, not charged later", async () => {
    const blocker = await impersonate(await token.blocklister());
    const subs = createSubscriptions({ chainId: 137, contract: subsC.target, payeeKey: xpubFromPhrase(PHRASE), provider: ethers.provider, gasWallet: gas, fee: "1",
      feeRecipient: project.address, store: subStore, confirmations: 1 });
    await (await token.connect(blocker).blocklist(project.address)).wait();
    const s = await subs.createPlan({ amount: "500", interval: "month", periods: 3 });
    const p = await subs.prepare({ subscriptionId: s.id, payer: buyer.address });
    await subs.begin({ subscriptionId: s.id, mandateSig: await sign(buyer, p.mandate), permitSig: await sign(buyer, p.permit) });
    expect(await token.balanceOf(s.payee)).to.equal(yen(500)); // the full amount: the fee was refused
    await (await token.connect(blocker).unBlocklist(project.address)).wait();
    await (await token.connect(blocker).blocklist(s.payee)).wait();
    const paid = await token.balanceOf(buyer.address);
    await time.increase(MONTH + 4 * 86400);
    await subs.tick();
    expect((await subs.get(s.id)).missed).to.deep.equal([1]);
    expect(await token.balanceOf(buyer.address)).to.equal(paid);
    await (await token.connect(blocker).unBlocklist(s.payee)).wait();
  });

  it("sweep: each order address moves its balance with a signed transfer the gas wallet sends", async () => {
    const [w] = receivingWallets(PHRASE, 1, undefined, 0);
    const bal = await token.balanceOf(w.address);
    expect(bal).to.be.greaterThan(0n);
    const now = (await ethers.provider.getBlock("latest")).timestamp;
    const nonce = ethers.hexlify(ethers.randomBytes(32));
    const domain = { name: "JPY Coin", version: "1", chainId: 137, verifyingContract: JPYC };
    const types = { TransferWithAuthorization: [{ name: "from", type: "address" }, { name: "to", type: "address" }, { name: "value", type: "uint256" }, { name: "validAfter", type: "uint256" }, { name: "validBefore", type: "uint256" }, { name: "nonce", type: "bytes32" }] };
    const sig = ethers.Signature.from(await w.signTypedData(domain, types, { from: w.address, to: other.address, value: bal, validAfter: 0, validBefore: now + 3600, nonce }));
    const before = await token.balanceOf(other.address);
    await (await token.connect(gas).transferWithAuthorization(w.address, other.address, bal, 0, now + 3600, nonce, sig.v, sig.r, sig.s)).wait();
    expect(await token.balanceOf(w.address)).to.equal(0n);
    expect(await token.balanceOf(other.address)).to.equal(before + bal);
  });
});
