// On Polygon, an escrow for JPYC cannot be deployed from this code without the project's 1 JPYC to the project's
// address. Runs only with the local chain set to Polygon: npm run test:polygon (HARDHAT_CHAIN_ID=137).
const { expect } = require("chai");
const { ethers, network } = require("hardhat");

const JPYC = "0xE7C3D8C9a439feDe00D2600032D5dB0Be71C3c29";
const PROJECT = "0xA20Ec6b08405c94c2Cd4A7846094d6e589971F8f";
const E = (n) => ethers.parseUnits(String(n), 18);

describe("Contract: the project fee is part of the code on Polygon", function () {
  before(async function () {
    if ((await ethers.provider.getNetwork()).chainId !== 137n) this.skip();
    // a token at JPYC's address on this local "Polygon"
    const mock = await (await ethers.getContractFactory("MockToken")).deploy();
    await network.provider.send("hardhat_setCode", [JPYC, await ethers.provider.getCode(mock.target)]);
  });
  const make = (token, recipient, fee) => ethers.getContractFactory("ServiceEscrow").then((F) => F.deploy(token, E(1000000), recipient, fee));

  it("refuses JPYC without the project's fee, or with it going elsewhere", async () => {
    const [, other] = await ethers.getSigners();
    for (const [r, f] of [[ethers.ZeroAddress, 0], [PROJECT, 0], [PROJECT, E(1) - 1n], [other.address, E(1)]]) {
      await expect(make(JPYC, r, f)).to.be.revertedWithCustomError(await ethers.getContractFactory("ServiceEscrow"), "BadParams");
    }
  });

  it("deploys with 1 JPYC (or more) to the project's address", async () => {
    const e = await make(JPYC, PROJECT, E(1));
    expect(await e.projectRecipient()).to.equal(PROJECT);
    expect(await e.projectFee()).to.equal(E(1));
    expect(await (await make(JPYC, PROJECT, E(2))).projectFee()).to.equal(E(2));
  });

  it("leaves other tokens free", async () => {
    const other = await (await ethers.getContractFactory("MockToken")).deploy();
    expect(await (await make(other.target, ethers.ZeroAddress, 0)).projectFee()).to.equal(0n);
  });

  it("the factory makes the same check", async () => {
    const f = await (await ethers.getContractFactory("EscrowFactory")).deploy();
    await expect(f.create(JPYC, E(1000000), ethers.ZeroAddress, 0)).to.be.reverted;
    await f.create(JPYC, E(1000000), PROJECT, E(1));
  });
});

// A shop that sets nothing about fees: on Polygon its payments, subscriptions and payment links each pay the project 1 JPYC,
// through the PaySplitter and Subscriptions deployed for everyone (the same addresses scripts/deploy-mainnet.cjs puts there).
describe("Servers: on Polygon a shop pays the project 1 JPYC by default", function () {
  const PROXY = "0x4e59b44847b379578588920cA78FbF26c0B4956C";
  const PROXY_CODE = "0x7fffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffe03601600081602082378035828234f58015156039578182fd5b8082525050506014600cf3";
  const { createCheckout, PROJECT_FEE } = require("../server/checkout.cjs");
  const { createSubscriptions } = require("../server/subscriptions.cjs");
  const { createPayRelay } = require("../server/pay-relay.cjs");
  let token, buyer, shop, gas, relayKey;

  before(async function () {
    if ((await ethers.provider.getNetwork()).chainId !== 137n) this.skip();
    [buyer, shop, gas, relayKey] = await ethers.getSigners();
    const mock = await (await ethers.getContractFactory("MockToken")).deploy();
    await network.provider.send("hardhat_setCode", [JPYC, await ethers.provider.getCode(mock.target)]);
    token = await ethers.getContractAt("MockToken", JPYC);
    await token.mint(buyer.address, E(10000));
    // the deterministic deployment proxy, then both contracts through it, as on the real chain
    await network.provider.send("hardhat_setCode", [PROXY, PROXY_CODE]);
    // The address depends on the exact bytecode, and the bytecode's metadata on the source bytes (line endings
    // included): a checkout that compiles to other bytes lands elsewhere. Put the code at the deployed addresses
    // then, with the one storage slot a constructor sets (the reentrancy flag: slot 3 in Subscriptions, after EIP712's two fallback strings and the states), so the servers find it where they look.
    for (const [name, target, flagSlot] of [["PaySplitter", PROJECT_FEE.splitter, 0], ["Subscriptions", PROJECT_FEE.subscriptions, 3]]) {
      const code = (await ethers.getContractFactory(name)).bytecode;
      await (await gas.sendTransaction({ to: PROXY, data: ethers.concat([ethers.ZeroHash, code]) })).wait();
      if ((await ethers.provider.getCode(target)) !== "0x") continue;
      const landed = ethers.getCreate2Address(PROXY, ethers.ZeroHash, ethers.keccak256(code));
      await network.provider.send("hardhat_setCode", [target, await ethers.provider.getCode(landed)]);
      await network.provider.send("hardhat_setStorageAt", [target, ethers.toBeHex(flagSlot, 32), ethers.toBeHex(1, 32)]);
    }
    expect(await ethers.provider.getCode(PROJECT_FEE.splitter)).to.not.equal("0x");
    expect(await ethers.provider.getCode(PROJECT_FEE.subscriptions)).to.not.equal("0x");
  });

  it("the checkout: no token, no splitter, no fee given; the buyer's one signature pays the shop and the project 1", async () => {
    const checkout = createCheckout({ payee: shop.address, provider: ethers.provider, gasWallet: gas, confirmations: 1 });
    const inv = await checkout.createInvoice({ amount: "100" });
    const v = checkout.publicView(inv);
    expect(v).to.include({ splitter: PROJECT_FEE.splitter, fee: "1", feeRecipient: PROJECT });
    const before = await token.balanceOf(PROJECT);
    const validBefore = (await ethers.provider.getBlock("latest")).timestamp + 600;
    const sig = ethers.Signature.from(await buyer.signTypedData({ name: v.tokenName, version: v.tokenVersion, chainId: 137, verifyingContract: JPYC },
      { ReceiveWithAuthorization: [{ name: "from", type: "address" }, { name: "to", type: "address" }, { name: "value", type: "uint256" }, { name: "validAfter", type: "uint256" }, { name: "validBefore", type: "uint256" }, { name: "nonce", type: "bytes32" }] },
      { from: buyer.address, to: v.splitter, value: E(100), validAfter: 0, validBefore, nonce: inv.nonce }));
    const paid = await checkout.submit({ invoiceId: inv.id, payer: buyer.address, validBefore: String(validBefore), sig: { v: sig.v, r: sig.r, s: sig.s } });
    expect(paid.status).to.equal("paid");
    expect((await token.balanceOf(PROJECT)) - before).to.equal(E(1));
    expect(await token.balanceOf(shop.address)).to.equal(E(99));
  });

  it("a shop can still turn it off (splitter: null) or set a fee of its own", async () => {
    const off = createCheckout({ payee: shop.address, provider: ethers.provider, gasWallet: gas, splitter: null });
    expect(off.publicView(await off.createInvoice({ amount: "100" }))).to.include({ splitter: null, fee: null });
    const own = createCheckout({ payee: shop.address, provider: ethers.provider, gasWallet: gas, fee: "2", feeRecipient: relayKey.address });
    expect(own.publicView(await own.createInvoice({ amount: "100" }))).to.include({ fee: "2", feeRecipient: relayKey.address });
  });

  it("subscriptions: no contract, no fee given; each period pays the project 1", async () => {
    const subs = createSubscriptions({ payee: shop.address, provider: ethers.provider, gasWallet: gas, confirmations: 1 });
    const s = await subs.createPlan({ amount: "50", interval: "month", periods: 2 });
    const p = await subs.prepare({ subscriptionId: s.id, payer: buyer.address });
    expect(p.mandate.domain.verifyingContract).to.equal(PROJECT_FEE.subscriptions);
    expect(p.mandate.message.plan).to.include({ fee: E(1).toString(), feeRecipient: PROJECT });
    const before = await token.balanceOf(PROJECT);
    const sign = (t) => buyer.signTypedData(t.domain, t.types, t.message);
    const begun = await subs.begin({ subscriptionId: s.id, mandateSig: await sign(p.mandate), permitSig: await sign(p.permit) });
    expect(begun.status).to.equal("active");
    expect((await token.balanceOf(PROJECT)) - before).to.equal(E(1));
  });

  it("a shop's own relay (payment links, the register) takes its fee to the project; an open relay keeps its own", async () => {
    const own = createPayRelay({ signer: relayKey, splitter: PROJECT_FEE.splitter, token: JPYC, payees: [shop.address] });
    const info = await own.info();
    expect(info.feeRecipient).to.equal(PROJECT);
    const ref = ethers.hexlify(ethers.randomBytes(32));
    const validBefore = (await ethers.provider.getBlock("latest")).timestamp + 600;
    const nonce = ethers.keccak256(ethers.AbiCoder.defaultAbiCoder().encode(["address", "bytes32", "address", "uint256"], [shop.address, ref, PROJECT, E(1)]));
    const sig = await buyer.signTypedData({ name: "JPY Coin", version: "1", chainId: 137, verifyingContract: JPYC },
      { ReceiveWithAuthorization: [{ name: "from", type: "address" }, { name: "to", type: "address" }, { name: "value", type: "uint256" }, { name: "validAfter", type: "uint256" }, { name: "validBefore", type: "uint256" }, { name: "nonce", type: "bytes32" }] },
      { from: buyer.address, to: PROJECT_FEE.splitter, value: E(30), validAfter: 0, validBefore, nonce });
    const before = await token.balanceOf(PROJECT);
    await own.pay({ token: JPYC, payer: buyer.address, payee: shop.address, amount: E(30).toString(), ref, fee: E(1).toString(), feeRecipient: PROJECT, validBefore: String(validBefore), sig });
    expect((await token.balanceOf(PROJECT)) - before).to.equal(E(1));
    const open = createPayRelay({ signer: relayKey, splitter: PROJECT_FEE.splitter, token: JPYC });
    expect((await open.info()).feeRecipient).to.equal(relayKey.address);
  });
});
