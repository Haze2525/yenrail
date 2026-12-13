// The gas station: tops up the gas wallets of shops that pay the fee, so a shop never buys or holds the chain's coin.
const { expect } = require("chai");
const { ethers } = require("hardhat");
const http = require("node:http");
const { createGasStation } = require("../server/gas-station.cjs");
const { yen } = require("./helpers.cjs");

const AUTH = [{ name: "from", type: "address" }, { name: "to", type: "address" }, { name: "value", type: "uint256" }, { name: "validAfter", type: "uint256" }, { name: "validBefore", type: "uint256" }, { name: "nonce", type: "bytes32" }];
const POL = (n) => ethers.parseEther(String(n));

describe("Gas station (tops up the gas wallets of shops that pay the fee)", () => {
  let token, splitter, subs, buyer, shop, project, owner, other, station, gasWallet;
  const make = (over = {}) => createGasStation(Object.assign({ signer: owner, splitter: splitter.target, subscriptions: subs.target, feeRecipient: project.address, token: token.target, minFee: "5", fromBlock: 0, confirmations: 1 }, over));
  const bal = (a) => ethers.provider.getBalance(a.address || a);
  // what a shop's server does: its gas wallet sends the buyer's signed payment to the splitter
  async function pay(from, { fee = yen(5), feeRecipient = project.address, amount = yen(100) } = {}) {
    const ref = ethers.hexlify(ethers.randomBytes(32));
    const validBefore = (await ethers.provider.getBlock("latest")).timestamp + 600;
    const nonce = ethers.keccak256(ethers.AbiCoder.defaultAbiCoder().encode(["address", "bytes32", "address", "uint256"], [shop.address, ref, feeRecipient, fee]));
    const sig = ethers.Signature.from(await buyer.signTypedData({ name: "JPY Coin", version: "1", chainId: 31337, verifyingContract: token.target }, { ReceiveWithAuthorization: AUTH }, { from: buyer.address, to: splitter.target, value: amount, validAfter: 0, validBefore, nonce }));
    const tx = await splitter.connect(from).pay({ token: token.target, payer: buyer.address, payee: shop.address, amount, ref, feeRecipient, fee }, { validAfter: 0, validBefore, v: sig.v, r: sig.r, s: sig.s });
    return tx.wait();
  }

  beforeEach(async () => {
    [buyer, shop, project, owner, other] = await ethers.getSigners();
    token = await (await ethers.getContractFactory("MockToken")).deploy();
    splitter = await (await ethers.getContractFactory("PaySplitter")).deploy();
    subs = await (await ethers.getContractFactory("Subscriptions")).deploy();
    await token.mint(buyer.address, yen(100000));
    gasWallet = ethers.Wallet.createRandom().connect(ethers.provider); // a shop's new gas wallet: empty
    station = make();
  });

  it("a new gas wallet gets one small first top-up, once", async () => {
    const r = await station.register({ address: gasWallet.address }, "203.0.113.1");
    expect(r).to.include({ seeded: true, amount: "0.3" });
    expect(await bal(gasWallet)).to.equal(POL(0.3));
    const again = await station.register({ address: gasWallet.address }, "203.0.113.1");
    expect(again).to.include({ seeded: false });
    expect(await bal(gasWallet)).to.equal(POL(0.3));
    // a wallet that already holds enough is given nothing
    expect(await station.register({ address: other.address }, "203.0.113.2")).to.include({ seeded: false, reason: "has_enough" });
  });

  it("limits the first top-ups: per client a day, in all a day, never to a contract or a refused address", async () => {
    const code = (p) => p.then(() => "ok", (e) => e.code);
    const fresh = () => ({ address: ethers.Wallet.createRandom().address });
    const s = make({ seedsPerClientPerDay: 2, seedsPerDay: 3, screen: async (a) => a === other.address });
    expect([await code(s.register(fresh(), "c1")), await code(s.register(fresh(), "c1")), await code(s.register(fresh(), "c1"))]).to.deep.equal(["ok", "ok", "too_many"]);
    expect([await code(s.register(fresh(), "c2")), await code(s.register(fresh(), "c3"))]).to.deep.equal(["ok", "busy"]);
    expect(await code(s.register({ address: splitter.target }, "c4"))).to.equal("bad_request");
    expect(await code(s.register({ address: other.address }, "c4"))).to.equal("refused");
    expect(await code(s.register({ address: "nope" }, "c4"))).to.equal("bad_request");
  });

  it("tops up a wallet that sends fee-paying payments when it runs low, and never more than its payments allow", async () => {
    await station.register({ address: gasWallet.address }, "c");
    await pay(gasWallet);
    await pay(gasWallet);
    // the wallet runs low (it spent on other things too): the station brings it back up, within its budget
    await (await gasWallet.sendTransaction({ to: other.address, value: (await bal(gasWallet)) - POL(0.05) })).wait();
    const before = await bal(gasWallet);
    const r = await station.tick();
    expect(r.read).to.equal(2);
    expect(r.toppedUp.map((x) => x.address)).to.deep.equal([gasWallet.address]);
    // budget: the seed (0.3) + 2 payments × 0.15 = 0.6 in all; 0.3 was given as the seed → 0.3 more
    expect((await bal(gasWallet)) - before).to.equal(POL(0.3));
    // it drains again with no new payment: nothing more
    await (await gasWallet.sendTransaction({ to: other.address, value: POL(0.25) })).wait();
    const r2 = await station.tick();
    expect(r2.toppedUp).to.deep.equal([]);
    expect(r2.skipped).to.deep.equal([{ address: gasWallet.address, reason: "budget" }]);
    // more payments, more budget
    for (let i = 0; i < 6; i++) await pay(gasWallet);
    await (await gasWallet.sendTransaction({ to: other.address, value: (await bal(gasWallet)) - POL(0.01) })).wait();
    const b3 = await bal(gasWallet);
    await station.tick();
    expect((await bal(gasWallet)) - b3).to.equal(POL(0.9)); // 6 × 0.15, short of the target (1)
  });

  it("a wallet with enough is left alone; one that tops it up is only read once", async () => {
    await station.register({ address: gasWallet.address }, "c");
    await pay(gasWallet);
    const before = await bal(gasWallet);
    expect(before).to.be.lt(POL(0.3));
    const r = await station.tick();
    expect(r.toppedUp.length).to.equal(1);
    const after = await bal(gasWallet);
    expect(after - before).to.equal(POL(0.15));
    expect((await station.tick()).read).to.equal(0); // the same payment is not counted again
  });

  it("does not count a payment whose fee is below the least, goes elsewhere, or is in another token; nor a wallet that never paid", async () => {
    await station.register({ address: gasWallet.address }, "c");
    await pay(gasWallet, { fee: yen(4) });
    await pay(gasWallet, { feeRecipient: other.address });
    await (await gasWallet.sendTransaction({ to: other.address, value: (await bal(gasWallet)) - POL(0.01) })).wait();
    const idle = ethers.Wallet.createRandom();
    await station.register({ address: idle.address }, "c2");
    await (await owner.sendTransaction({ to: other.address, value: 1n })).wait();
    const r = await station.tick();
    expect(r.read).to.equal(0);
    expect(r.toppedUp).to.deep.equal([]);
  });

  it("counts a subscription's collections whose fee goes to the fee recipient", async () => {
    await station.register({ address: gasWallet.address }, "c");
    const now = (await ethers.provider.getBlock("latest")).timestamp;
    const plan = { token: token.target, payer: buyer.address, payee: shop.address, amount: yen(50), feeRecipient: project.address, fee: yen(5), start: now, interval: 86400, grace: 86400, periods: 3, ref: ethers.id("s"), canceller: ethers.ZeroAddress };
    const deadline = now + 3600;
    const mandate = await buyer.signTypedData({ name: "Subscriptions", version: "1", chainId: 31337, verifyingContract: subs.target },
      { Mandate: [{ name: "plan", type: "Plan" }, { name: "deadline", type: "uint256" }], Plan: Object.keys(plan).map((k) => ({ name: k, type: { token: "address", payer: "address", payee: "address", amount: "uint256", feeRecipient: "address", fee: "uint256", start: "uint64", interval: "uint32", grace: "uint32", periods: "uint32", ref: "bytes32", canceller: "address" }[k] })) },
      { plan, deadline });
    await token.connect(buyer).approve(subs.target, yen(150));
    await (await subs.connect(gasWallet).begin(plan, deadline, mandate, { value: 0, deadline: 0, v: 0, r: ethers.ZeroHash, s: ethers.ZeroHash })).wait();
    const before = await bal(gasWallet);
    const r = await station.tick();
    expect(r.read).to.equal(1);
    expect((await bal(gasWallet)) - before).to.equal(POL(0.15));
  });

  it("stops when its own wallet runs low, and keeps what it knows across a restart", async () => {
    const kv = new Map();
    const store = { get: (k) => kv.get(k) || null, set: (k, v) => void kv.set(k, JSON.parse(JSON.stringify(v))) };
    const poor = ethers.Wallet.createRandom().connect(ethers.provider);
    await (await owner.sendTransaction({ to: poor.address, value: POL(0.9) })).wait();
    const s = make({ signer: poor, store });
    await s.register({ address: gasWallet.address }, "c"); // 0.9 → 0.6 left, the reserve is 0.5
    let code = null;
    await s.register({ address: ethers.Wallet.createRandom().address }, "c2").catch((e) => (code = e.code));
    expect(code).to.equal("station_low");
    // a second station on the same store does not seed the same wallet again
    await (await owner.sendTransaction({ to: poor.address, value: POL(5) })).wait();
    const s2 = make({ signer: poor, store });
    await (await gasWallet.sendTransaction({ to: other.address, value: POL(0.2) })).wait();
    expect(await s2.register({ address: gasWallet.address }, "c")).to.include({ seeded: false, reason: "already_seeded" });
  });

  it("over HTTP: register and status", async () => {
    const server = await new Promise((ok) => { const x = http.createServer(station.handler).listen(0, "127.0.0.1", () => ok(x)); });
    try {
      const base = `http://127.0.0.1:${server.address().port}`;
      const r = await fetch(base + "/register", { method: "POST", body: JSON.stringify({ address: gasWallet.address }) });
      expect((await r.json()).seeded).to.equal(true);
      const st = await (await fetch(base + "/status")).json();
      expect(st).to.include({ address: owner.address, chainId: 31337, seeds: 1 });
      expect((await fetch(base + "/register", { method: "POST", body: "{" })).status).to.equal(400);
    } finally {
      server.close();
    }
  });
});

// A shop that sets nothing about gas: the server makes its gas wallet, the station sends its first coin, the shop takes
// payments, and the station keeps the wallet up. The shop's owner never sees the chain's coin.
describe("Gas station with the standalone checkout (a shop that never holds the chain's coin)", () => {
  const fs = require("node:fs");
  const os = require("node:os");
  const path = require("node:path");
  const { createStandalone } = require("../server/standalone.cjs");
  const { PROJECT_FEE } = require("../server/checkout.cjs");

  it("the server makes a gas wallet, is seeded, pays through it, and is topped up from the fees it paid", async () => {
    const [buyer, shop, project, owner] = await ethers.getSigners();
    const token = await (await ethers.getContractFactory("MockToken")).deploy();
    const splitter = await (await ethers.getContractFactory("PaySplitter")).deploy();
    await token.mint(buyer.address, yen(10000));
    const station = createGasStation({ signer: owner, splitter: splitter.target, feeRecipient: project.address, token: token.target, minFee: "5", fromBlock: 0, confirmations: 1 });
    const stationServer = await new Promise((ok) => { const x = http.createServer(station.handler).listen(0, "127.0.0.1", () => ok(x)); });
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "yenrail-gas-"));
    const s = await createStandalone({
      CHAIN_ID: "31337", API_KEY: "api-key-for-gas-test-0123456789", PORT: "0", STORE: "sqlite:" + path.join(dir, "pay.db"), PAYEE: shop.address,
      TOKEN: token.target, TOKEN_NAME: "JPY Coin", TOKEN_VERSION: "1", DECIMALS: "18", SPLITTER: splitter.target, FEE: "5", FEE_RECIPIENT: project.address,
      FROM_BLOCK: "0", WATCH_MS: "50", GAS_STATION_URL: `http://127.0.0.1:${stationServer.address().port}`,
    }, { provider: ethers.provider, log: () => {}, exit: false });
    try {
      const base = `http://127.0.0.1:${await s.start()}`;
      // the key file was made beside the store, readable by its owner only, and the station sent the first coin
      const keyFile = path.join(dir, "gas-wallet.key");
      expect(fs.existsSync(keyFile)).to.equal(true);
      const gasAddress = new ethers.Wallet(fs.readFileSync(keyFile, "utf8").trim()).address;
      expect(s.config.gasWallet).to.equal(gasAddress);
      expect((await s.gasStation).seeded).to.equal(true);
      expect(await ethers.provider.getBalance(gasAddress)).to.equal(POL(0.3));

      // payments: the buyer signs, the shop's own gas wallet sends
      const payOne = async () => {
        const inv = await (await fetch(base + "/pay/v1/invoices", { method: "POST", headers: { authorization: "Bearer api-key-for-gas-test-0123456789", "content-type": "application/json" }, body: JSON.stringify({ amount: "100" }) })).json();
        const v = await (await fetch(`${base}/pay/invoice/${inv.id}`)).json();
        const validBefore = (await ethers.provider.getBlock("latest")).timestamp + 600;
        const nonce = ethers.keccak256(ethers.AbiCoder.defaultAbiCoder().encode(["address", "bytes32", "address", "uint256"], [v.payee, ethers.id(inv.id), v.feeRecipient, yen(v.fee)]));
        const sig = ethers.Signature.from(await buyer.signTypedData({ name: v.tokenName, version: v.tokenVersion, chainId: 31337, verifyingContract: v.token }, { ReceiveWithAuthorization: AUTH }, { from: buyer.address, to: v.splitter, value: yen(100), validAfter: 0, validBefore, nonce }));
        const r = await (await fetch(base + "/pay/submit", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ invoiceId: inv.id, payer: buyer.address, validBefore: String(validBefore), sig: { v: sig.v, r: sig.r, s: sig.s } }) })).json();
        expect(r.status).to.equal("paid");
      };
      for (let i = 0; i < 3; i++) await payOne();
      expect(await token.balanceOf(project.address)).to.equal(yen(15));
      expect(await token.balanceOf(shop.address)).to.equal(yen(285));
      const before = await ethers.provider.getBalance(gasAddress);
      expect(before).to.be.lt(POL(0.3));
      const r = await station.tick();
      expect(r.toppedUp.map((x) => x.address)).to.deep.equal([gasAddress]);
      expect(await ethers.provider.getBalance(gasAddress)).to.be.gt(before);

      // a restart keeps the same gas wallet, and is not seeded twice
      await s.stop();
      const again = await createStandalone({
        CHAIN_ID: "31337", API_KEY: "api-key-for-gas-test-0123456789", PORT: "0", STORE: "sqlite:" + path.join(dir, "pay.db"), PAYEE: shop.address,
        TOKEN: token.target, TOKEN_NAME: "JPY Coin", TOKEN_VERSION: "1", DECIMALS: "18", SPLITTER: splitter.target, FEE: "5", FEE_RECIPIENT: project.address,
        FROM_BLOCK: "0", GAS_STATION_URL: `http://127.0.0.1:${stationServer.address().port}`,
      }, { provider: ethers.provider, log: () => {}, exit: false });
      await again.start();
      expect(again.config.gasWallet).to.equal(gasAddress);
      expect((await again.gasStation).seeded).to.equal(false);
      await again.stop();
    } finally {
      await s.stop();
      stationServer.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
    expect(PROJECT_FEE.amount).to.equal("5");
  });
});
