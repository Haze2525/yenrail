// The public relay (server/pay-relay.cjs) and the passkey wallet's logic (wallet/core.js): payments with no gas for
// anyone but the relay, paid for by 1 JPYC out of each payment; gift links; and what the wallet agrees to sign.
const { expect } = require("chai");
const { ethers } = require("hardhat");
const http = require("node:http");
const { time } = require("@nomicfoundation/hardhat-network-helpers");
const { createPayRelay } = require("../server/pay-relay.cjs");
const { splitNonce: checkoutSplitNonce } = require("../server/checkout.cjs");
const W = require("../wallet/core.js");
const { yen } = require("./helpers.cjs");

describe("Public relay and passkey wallet", () => {
  let token, splitter, gas, shop, other, relay, alice, bob;
  const tokenInfo = () => ({ address: token.target, name: "JPY Coin", version: "1", symbol: "JPYC", decimals: 18 });
  const cfg = () => ({ chainId: 31337, tokens: [tokenInfo()], splitters: [splitter.target] });
  const code = async (p) => {
    try {
      await p;
    } catch (e) {
      return e.code;
    }
    return "no_error";
  };
  const now = async () => (await ethers.provider.getBlock("latest")).timestamp;
  // what the wallet does: sign a PaySplitter payment and hand it to the relay
  async function body(signer, { payee, total, fee = yen(1), feeRecipient, ref = W.randomRef(), validBefore }) {
    const fr = feeRecipient || gas.address;
    const vb = validBefore || (await now()) + 600;
    const typed = W.splitTyped({ token: tokenInfo(), chainId: 31337, payer: signer.address, splitter: splitter.target, payee, total, ref, fee, feeRecipient: fr, validBefore: vb });
    const sig = await W.sign(signer, typed);
    return { token: token.target, payer: signer.address, payee, amount: total.toString(), ref, fee: fee.toString(), feeRecipient: fr, validAfter: "0", validBefore: String(vb), sig };
  }

  beforeEach(async () => {
    [gas, shop, other] = await ethers.getSigners();
    token = await (await ethers.getContractFactory("MockToken")).deploy();
    splitter = await (await ethers.getContractFactory("PaySplitter")).deploy();
    relay = createPayRelay({ signer: gas, splitter: splitter.target, token: token.target, symbol: "JPYC", decimals: 18, minFee: "1" });
    // wallets that hold no gas at all, like a passkey wallet
    alice = ethers.Wallet.createRandom();
    bob = ethers.Wallet.createRandom();
    await token.mint(alice.address, yen(5000));
  });

  describe("relay", () => {
    it("sends a payment, takes exactly its 1 JPYC, and the payer needs no gas", async () => {
      const r = await relay.pay(await body(alice, { payee: shop.address, total: yen(1200) }));
      expect(r.txHash).to.match(/^0x[0-9a-f]{64}$/);
      expect(r.feePaid).to.equal(yen(1).toString());
      expect(await token.balanceOf(shop.address)).to.equal(yen(1199));
      expect(await token.balanceOf(gas.address)).to.equal(yen(1));
      expect(await token.balanceOf(alice.address)).to.equal(yen(3800));
      expect(await ethers.provider.getBalance(alice.address)).to.equal(0n);
    });

    it("refuses a fee that does not go to the relay, or is below its minimum", async () => {
      expect(await code(relay.pay(await body(alice, { payee: shop.address, total: yen(100), feeRecipient: other.address })))).to.equal("wrong_fee_recipient");
      expect(await code(relay.pay(await body(alice, { payee: shop.address, total: yen(100), fee: yen(1) - 1n })))).to.equal("fee_too_low");
      expect(await code(relay.pay(await body(alice, { payee: shop.address, total: yen(1), fee: yen(1) })))).to.equal("bad_request");
      expect(await token.balanceOf(shop.address)).to.equal(0n);
    });

    it("refuses what would fail on chain before sending anything: a changed amount, a changed payee, too little balance", async () => {
      const gasBefore = await ethers.provider.getBalance(gas.address);
      const b = await body(alice, { payee: shop.address, total: yen(100) });
      expect(await code(relay.pay(Object.assign({}, b, { amount: yen(1000).toString() })))).to.equal("rejected");
      expect(await code(relay.pay(Object.assign({}, b, { payee: other.address })))).to.equal("rejected");
      expect(await code(relay.pay(await body(alice, { payee: shop.address, total: yen(9000) })))).to.equal("rejected");
      expect(await ethers.provider.getBalance(gas.address)).to.equal(gasBefore); // nothing sent, no gas spent
      expect(await token.balanceOf(shop.address)).to.equal(0n);
    });

    it("refuses an unknown token, a signature that ran out, and malformed input", async () => {
      const b = await body(alice, { payee: shop.address, total: yen(100) });
      expect(await code(relay.pay(Object.assign({}, b, { token: other.address })))).to.equal("unknown_token");
      expect(await code(relay.pay(Object.assign({}, b, { amount: "-1" })))).to.equal("bad_request");
      expect(await code(relay.pay(Object.assign({}, b, { payee: "0x1234" })))).to.equal("bad_request");
      expect(await code(relay.pay(Object.assign({}, b, { sig: "0x12" })))).to.equal("bad_signature");
      expect(await code(relay.pay(await body(alice, { payee: shop.address, total: yen(100), validBefore: (await now()) + 5 })))).to.equal("expired");
    });

    it("the same signed payment is paid once", async () => {
      const b = await body(alice, { payee: shop.address, total: yen(100) });
      await relay.pay(b);
      expect(await code(relay.pay(b))).to.equal("already_used"); // sent again (a lost reply): said plainly, nothing moves
      expect(await token.balanceOf(shop.address)).to.equal(yen(99));
    });

    it("limits how fast one payer can send", async () => {
      const r2 = createPayRelay({ signer: gas, splitter: splitter.target, token: token.target, minFee: "1", perMinute: 2 });
      await r2.pay(await body(alice, { payee: shop.address, total: yen(10) }));
      await r2.pay(await body(alice, { payee: shop.address, total: yen(10) }));
      expect(await code(r2.pay(await body(alice, { payee: shop.address, total: yen(10) })))).to.equal("rate_limited");
    });

    it("refuses to work below its gas floor", async () => {
      const r2 = createPayRelay({ signer: gas, splitter: splitter.target, token: token.target, minFee: "1", minGas: "100000000" });
      expect(await code(r2.pay(await body(alice, { payee: shop.address, total: yen(10) })))).to.equal("relay_low_gas");
    });

    it("sends a cancellation, once", async () => {
      const ref = W.randomRef();
      const nonce = W.splitNonce(shop.address, ref, gas.address, yen(1));
      const sig = await W.sign(alice, W.cancelTyped({ token: tokenInfo(), chainId: 31337, authorizer: alice.address, nonce }));
      await relay.cancel({ token: token.target, authorizer: alice.address, nonce, sig });
      expect(await token.authorizationState(alice.address, nonce)).to.equal(true);
      expect(await code(relay.cancel({ token: token.target, authorizer: alice.address, nonce, sig }))).to.equal("already_used");
      // a payment signed with that nonce can no longer run
      expect(await code(relay.pay(await body(alice, { payee: shop.address, total: yen(100), ref })))).to.equal("already_used");
    });

    it("sends only so many cancellations a day in all, whoever signs them (each costs the relay gas and carries no fee)", async () => {
      const r2 = createPayRelay({ signer: gas, splitter: splitter.target, token: token.target, minFee: "1", cancelsPerDayTotal: 3 });
      // a stranger makes a new key for every cancellation, so the limit per signer never applies
      const one = async (client) => {
        const w = ethers.Wallet.createRandom();
        const nonce = W.randomRef();
        const sig = await W.sign(w, W.cancelTyped({ token: tokenInfo(), chainId: 31337, authorizer: w.address, nonce }));
        return code(r2.cancel({ token: token.target, authorizer: w.address, nonce, sig }, client));
      };
      const before = await ethers.provider.getBalance(gas.address);
      expect([await one(), await one(), await one()]).to.deep.equal(["no_error", "no_error", "no_error"]);
      const spent = before - (await ethers.provider.getBalance(gas.address));
      expect(await one()).to.equal("rate_limited");
      expect(before - (await ethers.provider.getBalance(gas.address))).to.equal(spent);
      // and one client address gets the per-signer number, not one for every key it makes
      const r3 = createPayRelay({ signer: gas, splitter: splitter.target, token: token.target, minFee: "1", cancelsPerDay: 2 });
      const run = async () => {
        const w = ethers.Wallet.createRandom();
        const nonce = W.randomRef();
        const sig = await W.sign(w, W.cancelTyped({ token: tokenInfo(), chainId: 31337, authorizer: w.address, nonce }));
        return code(r3.cancel({ token: token.target, authorizer: w.address, nonce, sig }, "203.0.113.7"));
      };
      expect([await run(), await run(), await run()]).to.deep.equal(["no_error", "no_error", "rate_limited"]);
    });

    it("refuses bad settings", async () => {
      expect(() => createPayRelay({ signer: gas, splitter: splitter.target, token: token.target, minFee: "0" })).to.throw(/above zero/);
      expect(() => createPayRelay({ signer: gas, splitter: "0x1", token: token.target })).to.throw(/splitter/);
      expect(() => createPayRelay({ signer: gas, splitter: splitter.target })).to.throw(/token/);
    });

    it("HTTP: info, pay and CORS for wallets on other sites", async () => {
      const server = http.createServer((req, res) => relay.handler(req, res));
      await new Promise((r) => server.listen(0, "127.0.0.1", r));
      const base = `http://127.0.0.1:${server.address().port}`;
      try {
        const info = await (await fetch(base + "/info")).json();
        expect(info).to.deep.include({ chainId: 31337, splitter: splitter.target, feeRecipient: gas.address });
        expect(info.tokens[0]).to.include({ address: token.target, minFee: "1", decimals: 18 });
        const pre = await fetch(base + "/pay", { method: "OPTIONS" });
        expect(pre.status).to.equal(204);
        expect(pre.headers.get("access-control-allow-origin")).to.equal("*");
        const ok = await fetch(base + "/pay", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(await body(alice, { payee: shop.address, total: yen(50) })) });
        expect(ok.status).to.equal(200);
        const bad = await fetch(base + "/pay", { method: "POST", headers: { "content-type": "application/json" }, body: "{" });
        expect(bad.status).to.equal(400);
        expect((await bad.json()).error.code).to.equal("bad_request");
        expect((await fetch(base + "/nope")).status).to.equal(404);
      } finally {
        server.close();
      }
    });
  });

  describe("wallet: the key", () => {
    it("the same passkey output always gives the same wallet; another output gives another", () => {
      const a = new Uint8Array(32).fill(7);
      const b = new Uint8Array(32).fill(8);
      expect(W.deriveKey(a)).to.equal(W.deriveKey(a.slice()));
      expect(W.deriveKey(a.buffer)).to.equal(W.deriveKey(a));
      expect(W.deriveKey(a)).to.not.equal(W.deriveKey(b));
      expect(new ethers.Wallet(W.deriveKey(a)).address).to.match(/^0x[0-9a-fA-F]{40}$/);
      expect(() => W.deriveKey(new Uint8Array(16))).to.throw(/too little/);
    });
  });

  describe("wallet: what it agrees to sign", () => {
    const hintFor = (payee, ref, fee, feeRecipient, extra) => Object.assign({ kind: "split", payee, ref, fee: fee.toString(), feeRecipient }, extra || {});
    async function request(over = {}) {
      const ref = ethers.id("inv_" + "cd".repeat(16));
      const typed = W.splitTyped({ token: tokenInfo(), chainId: 31337, payer: alice.address, splitter: splitter.target, payee: shop.address, total: yen(1200), ref, fee: yen(1), feeRecipient: other.address, validBefore: 2e9 });
      return { typed: Object.assign(typed, over), hint: hintFor(shop.address, ref, yen(1), other.address, { memo: "Voice pack" }), ref };
    }

    it("a shop payment: shows who gets what, checked against the signed nonce", async () => {
      const { typed, hint } = await request();
      const d = W.describe(JSON.stringify(Object.assign({}, typed, { types: Object.assign({ EIP712Domain: [] }, typed.types) })), hint, cfg(), alice.address);
      expect(d).to.include({ ok: true, kind: "split", payee: shop.address, feeRecipient: other.address, memo: "Voice pack", validBefore: 2e9 });
      expect(d.total).to.equal(yen(1200));
      expect(d.fee).to.equal(yen(1));
    });

    it("the wallet's nonce is the shop's: an invoice signed in the wallet is accepted by the checkout", () => {
      const id = "inv_" + "ef".repeat(16);
      expect(W.splitNonce(shop.address, ethers.id(id), other.address, yen(1))).to.equal(checkoutSplitNonce(shop.address, id, other.address, yen(1)));
    });

    it("refuses when the page lies about the payee, the fee or the fee recipient", async () => {
      const { typed, ref } = await request();
      expect(W.describe(typed, hintFor(other.address, ref, yen(1), other.address), cfg(), alice.address).error).to.equal("unverified");
      expect(W.describe(typed, hintFor(shop.address, ref, 0n, other.address), cfg(), alice.address).error).to.equal("unverified");
      expect(W.describe(typed, hintFor(shop.address, ref, yen(1), shop.address), cfg(), alice.address).error).to.equal("unverified");
      expect(W.describe(typed, null, cfg(), alice.address).error).to.equal("unverified");
    });

    it("refuses a contract it does not know, another chain, an unknown token, someone else's account", async () => {
      const { typed, hint } = await request();
      const m = (x) => Object.assign({}, typed.message, x);
      expect(W.describe(Object.assign({}, typed, { message: m({ to: other.address }) }), hint, cfg(), alice.address).error).to.equal("unknown_contract");
      expect(W.describe(Object.assign({}, typed, { domain: Object.assign({}, typed.domain, { chainId: 137 }) }), hint, cfg(), alice.address).error).to.equal("wrong_chain");
      expect(W.describe(Object.assign({}, typed, { domain: Object.assign({}, typed.domain, { verifyingContract: other.address }) }), hint, cfg(), alice.address).error).to.equal("unknown_token");
      expect(W.describe(Object.assign({}, typed, { domain: Object.assign({}, typed.domain, { name: "Other" }) }), hint, cfg(), alice.address).error).to.equal("unknown_token");
      expect(W.describe(typed, hint, cfg(), bob.address).error).to.equal("not_me");
    });

    it("refuses other kinds of signature and changed field lists", async () => {
      const { typed, hint } = await request();
      expect(W.describe(Object.assign({}, typed, { primaryType: "Permit" }), hint, cfg(), alice.address).error).to.equal("unsupported");
      const fewer = { ReceiveWithAuthorization: typed.types.ReceiveWithAuthorization.slice(0, 5) };
      expect(W.describe(Object.assign({}, typed, { types: fewer }), hint, cfg(), alice.address).error).to.equal("unsupported");
      expect(W.describe(Object.assign({}, typed, { message: Object.assign({}, typed.message, { validAfter: "5" }) }), hint, cfg(), alice.address).error).to.equal("unsupported");
      expect(W.describe("{not json", hint, cfg(), alice.address).error).to.equal("malformed");
      expect(W.describe(Object.assign({}, typed, { message: Object.assign({}, typed.message, { value: "0" }) }), hint, cfg(), alice.address).error).to.equal("malformed");
    });

    it("a plain signed transfer shows its recipient as is", async () => {
      const typed = {
        domain: { name: "JPY Coin", version: "1", chainId: 31337, verifyingContract: token.target },
        types: { TransferWithAuthorization: W.TYPES.TransferWithAuthorization },
        primaryType: "TransferWithAuthorization",
        message: { from: alice.address, to: shop.address, value: yen(300).toString(), validAfter: "0", validBefore: "2000000000", nonce: ethers.ZeroHash.replace(/0$/, "1") },
      };
      expect(W.describe(typed, { kind: "direct" }, cfg(), alice.address)).to.include({ ok: true, kind: "transfer", payee: shop.address });
    });
  });

  describe("wallet: links", () => {
    it("a gift link: funded with the amount and the claim fee, claimed whole by someone with no gas", async () => {
      const holder = ethers.Wallet.createRandom();
      const url = W.giftLink("https://wallet.example/#home", holder.privateKey);
      expect(url).to.match(/^https:\/\/wallet\.example\/#claim=[A-Za-z0-9_-]{43}$/);
      const r = W.route(new URL(url).hash);
      expect(r).to.deep.equal({ name: "claim", key: holder.privateKey });
      // alice funds it: 500 for bob + 1 for the claim, + 1 for this payment
      await relay.pay(await body(alice, { payee: holder.address, total: yen(502) }));
      expect(await token.balanceOf(holder.address)).to.equal(yen(501));
      // bob opens the link: the link's key pays bob through the relay
      await relay.pay(await body(new ethers.Wallet(r.key), { payee: bob.address, total: yen(501) }));
      expect(await token.balanceOf(bob.address)).to.equal(yen(500));
      expect(await token.balanceOf(holder.address)).to.equal(0n);
      expect(await token.balanceOf(gas.address)).to.equal(yen(2));
    });

    it("a pay link: anyone can pay the address the amount; each payment from one payer gets its own nonce", async () => {
      const url = W.payLink("https://wallet.example/", { to: shop.address, amount: "800", memo: "Commission", id: "a1b2" });
      const r = W.route(new URL(url).hash);
      expect(r).to.include({ name: "pay", to: shop.address, amount: "800", memo: "Commission", id: "a1b2" });
      await relay.pay(await body(alice, { payee: shop.address, total: yen(800), ref: W.linkRef(r.id, 0) }));
      expect(await code(relay.pay(await body(alice, { payee: shop.address, total: yen(800), ref: W.linkRef(r.id, 0) })))).to.equal("already_used");
      await relay.pay(await body(alice, { payee: shop.address, total: yen(800), ref: W.linkRef(r.id, 1) }));
      expect(await token.balanceOf(shop.address)).to.equal(yen(1598));
    });

    it("malformed links go nowhere", () => {
      expect(W.route("#claim=abc").name).to.equal("bad_link");
      expect(W.route("#claim=" + W.b64u.enc(new Uint8Array(32))).name).to.equal("bad_link"); // a zero key
      expect(W.route("#pay?to=0x12&amount=5").name).to.equal("bad_link");
      expect(W.route("#pay?to=" + ethers.ZeroAddress + "&amount=-5").name).to.equal("bad_link");
      expect(W.route("#popup").name).to.equal("popup");
      expect(W.route("").name).to.equal("home");
    });

    it("amounts read the way people write them", () => {
      expect(W.fmt(yen(1234567), 18)).to.equal("1,234,567");
      expect(W.fmt(yen(1) / 2n, 18)).to.equal("0.5");
      expect(W.fmt(0n, 18)).to.equal("0");
    });
  });

  it("a signature made ahead that ran out cannot be relayed", async () => {
    const b = await body(alice, { payee: shop.address, total: yen(100), validBefore: (await now()) + 100 });
    await time.increase(200);
    expect(await code(relay.pay(b))).to.equal("expired");
  });
});
