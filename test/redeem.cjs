// Back to yen: the shop's JPYC goes to JPYC EX, which pays yen into the shop's bank account at face value. JPYC EX
// redeems only a transfer of exactly the booked quantity, from the registered wallet, before the booking's deadline.
// These tests hold that none of the three can come out wrong, and that the server can never send it by itself.
const { expect } = require("chai");
const { ethers, network } = require("hardhat");
const http = require("node:http");
const Yenrail = require("../sdk/yenrail.js");
const { createCheckout, verifyWebhook } = require("../server/checkout.cjs");
const { yen } = require("./helpers.cjs");

const sleep = (ms) => new Promise((ok) => setTimeout(ok, ms));
const codeOf = async (p) => {
  try {
    await p;
  } catch (e) {
    return e.code;
  }
  return null;
};

describe("Back to yen through JPYC EX (redemption)", () => {
  let token, buyer, shop, gas, jpycEx, other;
  const KEY = "api-key-for-tests-0123456789";
  const SECRET = "whsec-for-tests-0123456789";
  const mapStore = () => {
    const m = new Map();
    return { m, get: (id) => m.get(id) || null, set: (id, v) => void m.set(id, v), del: (id) => void m.delete(id), list: (prefix = "") => [...m.entries()].filter(([k]) => k.startsWith(prefix)).map(([, v]) => v) };
  };
  const make = (extra = {}) =>
    createCheckout(Object.assign({
      token: token.target, tokenName: "JPY Coin", tokenVersion: "1", decimals: 18, chainId: 31337, symbol: "JPYC",
      payee: shop.address, provider: ethers.provider, gasWallet: gas, apiKey: KEY, fromBlock: 0, verifyEveryMs: 0,
      store: mapStore(), redeem: { wallet: shop.address },
    }, extra));
  const sdk = (signer) => Yenrail({ token: token.target, tokenName: "JPY Coin", tokenVersion: "1", decimals: 18, chainId: 31337, provider: network.provider, account: signer.address, pollMs: 5 });
  const pay = async (checkout, amount) => {
    const inv = await checkout.createInvoice({ amount });
    const v = checkout.publicView(inv);
    const d = await sdk(buyer).signDirect({ orderId: inv.id, payee: v.payee, amount: v.amount });
    await checkout.submit({ invoiceId: inv.id, payer: d.payer, validBefore: d.validBefore, sig: d.transfers[0].sig });
    return inv;
  };
  const sign = (signer, f) => signer.signTypedData(f.sign.domain, f.sign.types, f.sign.message);
  const inHours = (h) => new Date(Date.now() + h * 3600000).toISOString();

  beforeEach(async () => {
    [buyer, shop, gas, jpycEx, other] = await ethers.getSigners();
    token = await (await ethers.getContractFactory("MockToken")).deploy();
    await token.mint(buyer.address, yen(100000));
  });

  it("the registered wallet signs the exact booked transfer; the gas wallet sends it; it is sent once and told once", async () => {
    const got = [];
    const rx = http.createServer((req, res) => {
      let raw = "";
      req.on("data", (c) => (raw += c));
      req.on("end", () => {
        got.push({ raw, sig: req.headers["yenrail-signature"], body: JSON.parse(raw) });
        res.end();
      });
    });
    await new Promise((ok) => rx.listen(0, "127.0.0.1", ok));
    try {
      const checkout = make({ webhooks: [{ url: `http://127.0.0.1:${rx.address().port}/hook`, secret: SECRET }] });
      await pay(checkout, "5000");
      await pay(checkout, "1200");
      const r = await checkout.api.redeemable();
      expect(r).to.include({ object: "redeemable", wallet: shop.address, balance: "6200", booked: "0", available: "6200", elsewhere: "0", notifyAt: "3000", ready: true });

      const f = await checkout.createRedemption({ to: jpycEx.address, amount: "6,000", deadline: inHours(2), reference: "R-0001" });
      expect(f).to.include({ object: "redemption", status: "open", amount: "6000", yen: "6000", from: shop.address, to: jpycEx.address, reference: "R-0001", txHash: null });
      expect(f.check).to.deep.include({ to: jpycEx.address, amount: "6000", from: shop.address });
      expect(f.sign.message).to.include({ from: shop.address, to: jpycEx.address, value: yen(6000).toString() });
      // what is booked is no longer offered for another booking
      expect(await checkout.api.redeemable()).to.include({ booked: "6000", available: "200", ready: false });
      expect(await codeOf(checkout.createRedemption({ to: jpycEx.address, amount: "300", deadline: inHours(2) }))).to.equal("short");

      // only the registered wallet can sign it
      expect(await codeOf(checkout.submitRedemption(f.id, { signature: await sign(other, f) }))).to.equal("rejected");
      const sent = await checkout.submitRedemption(f.id, { signature: await sign(shop, f) });
      expect(sent).to.include({ status: "sent", sign: null, check: null });
      expect(await token.balanceOf(jpycEx.address)).to.equal(yen(6000));
      expect(await checkout.submitRedemption(f.id, { signature: await sign(shop, f) })).to.include({ status: "sent", txHash: sent.txHash });
      expect(await token.balanceOf(jpycEx.address)).to.equal(yen(6000));

      // the same booking cannot be prepared again
      expect(await codeOf(checkout.createRedemption({ to: jpycEx.address, amount: "100", deadline: inHours(2), reference: "R-0001" }))).to.equal("duplicate");
      const list = await checkout.api.redemptions({ status: "sent" });
      expect(list.data.map((x) => [x.id, x.amount])).to.deep.equal([[f.id, "6000"]]);

      for (let i = 0; i < 100 && !got.some((g) => g.body.type === "redemption.sent"); i++) await sleep(20);
      const note = got.find((g) => g.body.type === "redemption.sent");
      expect(verifyWebhook(note.raw, note.sig, SECRET)).to.equal(true);
      expect(note.body.data).to.include({ object: "redemption", id: f.id, status: "sent", amount: "6000" });
    } finally {
      rx.close();
    }
  });

  it("refuses what JPYC EX would not redeem: a fraction, a past deadline, the shop's own address, an address not allowed", async () => {
    const checkout = make({ redeem: { wallet: shop.address, to: [jpycEx.address] } });
    await pay(checkout, "4000");
    expect(await codeOf(checkout.createRedemption({ to: jpycEx.address, amount: "100.5", deadline: inHours(1) }))).to.equal("bad_amount");
    expect(await codeOf(checkout.createRedemption({ to: jpycEx.address, amount: "0", deadline: inHours(1) }))).to.equal("bad_amount");
    expect(await codeOf(checkout.createRedemption({ to: jpycEx.address, amount: "100", deadline: new Date(Date.now() - 60000).toISOString() }))).to.equal("bad_request");
    expect(await codeOf(checkout.createRedemption({ to: jpycEx.address, amount: "100" }))).to.equal("bad_request");
    expect(await codeOf(checkout.createRedemption({ to: shop.address, amount: "100", deadline: inHours(1) }))).to.equal("bad_request");
    expect(await codeOf(checkout.createRedemption({ to: other.address, amount: "100", deadline: inHours(1) }))).to.equal("bad_request");
    expect(await codeOf(checkout.createRedemption({ to: "0x1234", amount: "100", deadline: inHours(1) }))).to.equal("bad_request");
    // the same booking twice, before either is sent
    await checkout.createRedemption({ to: jpycEx.address, amount: "1000", deadline: 1e15 });
    expect(await codeOf(checkout.createRedemption({ to: jpycEx.address, amount: "1000", deadline: 1e15 }))).to.equal("duplicate");
  });

  it("sent from the wallet by hand: only a transfer from the registered wallet, of the booked quantity, counts; a cancelled one is not sent", async () => {
    const checkout = make();
    await pay(checkout, "3000");
    const f = await checkout.createRedemption({ to: jpycEx.address, amount: "2000", deadline: inHours(3) });
    // the wrong quantity
    const wrong = await (await token.connect(shop).transfer(jpycEx.address, yen(1999))).wait();
    expect(await codeOf(checkout.confirmRedemption(f.id, { txHash: wrong.hash }))).to.equal("not_sent");
    // the right quantity from another wallet (JPYC EX would not redeem it)
    await token.mint(other.address, yen(2000));
    const notRegistered = await (await token.connect(other).transfer(jpycEx.address, yen(2000))).wait();
    expect(await codeOf(checkout.confirmRedemption(f.id, { txHash: notRegistered.hash }))).to.equal("not_sent");
    // the right one
    await token.mint(shop.address, yen(1999)); // the wrong transfer above took some
    const right = await (await token.connect(shop).transfer(jpycEx.address, yen(2000))).wait();
    expect(await checkout.confirmRedemption(f.id, { txHash: right.hash })).to.include({ status: "sent", txHash: right.hash });
    // one transaction counts for one booking
    await token.mint(shop.address, yen(2000));
    const g = await checkout.createRedemption({ to: jpycEx.address, amount: "2000", deadline: inHours(4) });
    expect(await codeOf(checkout.confirmRedemption(g.id, { txHash: right.hash }))).to.equal("tx_used");
    expect((await checkout.cancelRedemption(g.id)).status).to.equal("cancelled");
    expect(await codeOf(checkout.submitRedemption(g.id, { signature: await sign(shop, g) }))).to.equal("not_open");
  });

  it("the signature runs out at the booking's deadline: once it has passed, the token refuses it", async () => {
    const checkout = make();
    await pay(checkout, "3000");
    const f = await checkout.createRedemption({ to: jpycEx.address, amount: "3000", deadline: inHours(1) });
    expect(BigInt(f.sign.message.validBefore)).to.be.lessThanOrEqual(BigInt((await ethers.provider.getBlock("latest")).timestamp + 3600));
    await network.provider.send("evm_increaseTime", [3700]);
    await network.provider.send("evm_mine");
    expect(await codeOf(checkout.submitRedemption(f.id, { signature: await sign(shop, f) }))).to.be.oneOf(["expired", "not_open"]);
    expect(await token.balanceOf(jpycEx.address)).to.equal(0n);
  });

  it("money in per-order addresses is shown as waiting elsewhere, and the API answers over HTTP with the key", async () => {
    const checkout = make({ payee: other.address, redeem: { wallet: shop.address } });
    await pay(checkout, "4500"); // paid to `other`, not to the registered wallet
    expect(await checkout.api.redeemable()).to.include({ balance: "0", elsewhere: "4500", available: "0", ready: false });
    const e = await codeOf(checkout.createRedemption({ to: jpycEx.address, amount: "4000", deadline: inHours(1) }));
    expect(e).to.equal("short");

    const server = http.createServer((req, res) => checkout.handler(req, res));
    await new Promise((ok) => server.listen(0, "127.0.0.1", ok));
    const base = `http://127.0.0.1:${server.address().port}`;
    try {
      const no = await fetch(base + "/v1/redeemable");
      expect(no.status).to.equal(401);
      const r = await (await fetch(base + "/v1/redeemable", { headers: { authorization: "Bearer " + KEY } })).json();
      expect(r).to.include({ object: "redeemable", elsewhere: "4500" });
      const made = await fetch(base + "/v1/redemptions", { method: "POST", headers: { authorization: "Bearer " + KEY, "content-type": "application/json" }, body: JSON.stringify({ to: jpycEx.address, amount: "1", deadline: inHours(1) }) });
      expect(made.status).to.equal(409);
      expect((await made.json()).error.code).to.equal("short");
    } finally {
      server.close();
    }
  });

  it("tells the shop once a day when the wallet holds enough to take back to yen", async () => {
    const store = mapStore();
    const checkout = make({ store, redeem: { wallet: shop.address, notifyAt: "2000" } });
    await pay(checkout, "1500");
    await checkout.tick();
    expect((await checkout.api.events({})).data.filter((e) => e.type === "redemption.ready")).to.have.length(0);
    await pay(checkout, "600");
    const fresh = make({ store, redeem: { wallet: shop.address, notifyAt: "2000" } }); // a new round of housekeeping
    await fresh.tick();
    const ready = (await fresh.api.events({})).data.filter((e) => e.type === "redemption.ready");
    expect(ready).to.have.length(1);
    expect(ready[0].data).to.include({ available: "2100", ready: true });
    await make({ store, redeem: { wallet: shop.address, notifyAt: "2000" } }).tick(); // the same day: the same event, not a second one
    expect((await fresh.api.events({})).data.filter((e) => e.type === "redemption.ready")).to.have.length(1);
  });

  it("scripts/redeem.cjs signs on the owner's machine, and refuses to sign when the server's terms differ from what was typed", async () => {
    const fs = require("node:fs");
    const os = require("node:os");
    const path = require("node:path");
    const { main } = require("../scripts/redeem.cjs");
    const owner = ethers.Wallet.createRandom();
    await token.mint(owner.address, yen(5000));
    const checkout = make({ payee: owner.address, redeem: { wallet: owner.address } });
    const server = http.createServer((req, res) => checkout.handler(req, res));
    await new Promise((ok) => server.listen(0, "127.0.0.1", ok));
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "redeem-"));
    const keyFile = path.join(dir, "api.txt");
    const walletKey = path.join(dir, "wallet.txt");
    fs.writeFileSync(keyFile, KEY);
    fs.writeFileSync(walletKey, owner.privateKey);
    const api = `http://127.0.0.1:${server.address().port}`;
    const logs = [];
    const io = { fetch, log: (l) => logs.push(l) };
    try {
      const st = await main(["--api", api, "--key-file", keyFile, "--status"], io);
      expect(st).to.include({ available: "5000" });
      const done = await main(["--api", api, "--key-file", keyFile, "--to", jpycEx.address, "--amount", "4,000", "--deadline", inHours(1), "--wallet-key", walletKey], io);
      expect(done).to.include({ status: "sent", amount: "4000" });
      expect(await token.balanceOf(jpycEx.address)).to.equal(yen(4000));
      // a prepared one whose terms differ from what the owner types is not signed
      const f = await checkout.createRedemption({ to: jpycEx.address, amount: "1000", deadline: inHours(2) });
      let err = null;
      try {
        await main(["--api", api, "--key-file", keyFile, "--redemption", f.id, "--to", other.address, "--wallet-key", walletKey], io);
      } catch (e) {
        err = e.message;
      }
      expect(err).to.match(/not the one you gave/);
      // a key that is not the registered wallet's is not used
      fs.writeFileSync(walletKey, ethers.Wallet.createRandom().privateKey);
      err = null;
      try {
        await main(["--api", api, "--key-file", keyFile, "--redemption", f.id, "--wallet-key", walletKey], io);
      } catch (e) {
        err = e.message;
      }
      expect(err).to.match(/registered wallet/);
      expect(await token.balanceOf(jpycEx.address)).to.equal(yen(4000));
    } finally {
      server.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("is only for JPYC, and only with a registered wallet", async () => {
    expect(() => make({ symbol: "USDC" })).to.throw(/for JPYC/);
    expect(() => make({ redeem: { wallet: "0x12" } })).to.throw(/registered at JPYC EX/);
    expect(() => make({ redeem: { wallet: shop.address, notifyAt: "1.5" } })).to.throw(/whole yen/);
    const off = make({ redeem: undefined });
    expect(await codeOf(off.api.redeemable())).to.equal("not_supported");
  });
});
