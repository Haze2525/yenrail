// The marketplace server over HTTP: wallets with consent, a deal from the site's server, the seller's agreement, a
// payment signed ahead while the buyer's wallet is short (opened when the tokens arrive), steps relayed for the users,
// reminders as webhooks, settlement after the review period, and what it refuses.
const { expect } = require("chai");
const http = require("node:http");
const { ethers, network } = require("hardhat");
const { time } = require("@nomicfoundation/hardhat-network-helpers");
const Yenrail = require("../sdk/yenrail.js");
const { createMarketplace } = require("../server/marketplace.cjs");
const { memoryKv } = require("../server/kv.cjs");
const { DAY, yen, deploy } = require("./helpers.cjs");

const API_KEY = "market-test-key-0123456789";

describe("Marketplace server", () => {
  let token, escrow, payer, payee, relayer, platform, other, market, server, base, hooks, hookServer, clock, kv;
  const listen = (h) => new Promise((r) => { const s = http.createServer(h).listen(0, "127.0.0.1", () => r(s)); });
  const call = async (method, path, body, auth) => {
    const r = await fetch(base + path, { method, headers: Object.assign({ "content-type": "application/json" }, auth ? { authorization: "Bearer " + auth } : {}), body: body ? JSON.stringify(body) : undefined });
    return { status: r.status, body: await r.json() };
  };
  const ok = async (...a) => {
    const r = await call(...a);
    if (r.status >= 300) throw new Error(`${a[0]} ${a[1]} -> ${r.status} ${JSON.stringify(r.body)}`);
    return r.body;
  };
  const session = async (userId) => (await ok("POST", "/v1/sessions", { userId }, API_KEY)).token;
  const sign = (signer, t) => { const types = Object.assign({}, t.types); delete types.EIP712Domain; return signer.signTypedData(t.domain, types, t.message); };
  async function register(signer, userId, consent = "2026-12-13") {
    const s = await session(userId);
    const { message } = await ok("POST", "/me/wallet/challenge", {}, s);
    await ok("POST", "/me/wallet", { address: signer.address, signature: await signer.signMessage(message), consent }, s);
    return s;
  }
  const userSdk = (signer, s) => Yenrail({ contract: escrow.target, token: token.target, chainId: 31337, provider: network.provider, account: signer.address, pollMs: 5, relay: (tx) => ok("POST", "/me/relay", tx, s) });
  const settle = async () => { await network.provider.send("evm_mine", []); return market.step(); };
  const types = () => hooks.map((h) => h.type);

  beforeEach(async function () {
    [payer, payee, relayer, platform, other] = await ethers.getSigners();
    await network.provider.send("hardhat_setBalance", [relayer.address, "0x3635C9ADC5DEA00000"]);
    // "project fee" tests: an escrow deployed with the project's 1 per deal, and a site that takes 1% of its own
    const withProject = /project fee/.test(this.currentTest.title);
    ({ token, escrow } = await deploy(1000000, withProject ? { recipient: other.address, fee: yen(1) } : {}));
    hooks = [];
    hookServer = await listen((req, res) => {
      let raw = "";
      req.on("data", (c) => (raw += c));
      req.on("end", () => { hooks.push(JSON.parse(raw)); res.end("ok"); });
    });
    clock = null;
    kv = memoryKv();
    market = createMarketplace({
      store: kv,
      apiKey: API_KEY, escrow: escrow.target, token: token.target, chainId: 31337, relayer, eip1193: network.provider,
      fee: (a) => a / 100n + (withProject ? 0n : yen(1)), feeRecipient: platform.address, confirmations: 0, fromBlock: await ethers.provider.getBlockNumber(),
      consent: { version: "2026-12-13", items: ["The site holds no money.", "Transfers on chain cannot be undone."] },
      endpoints: [{ url: `http://127.0.0.1:${hookServer.address().port}/hook`, secret: "whsec_test_0123456789abcdef" }],
      now: () => clock ?? Date.now(),
    });
    server = await listen(market.handler);
    base = `http://127.0.0.1:${server.address().port}`;
  });
  afterEach(() => { server.close(); hookServer.close(); market.stop(); });

  // the chain's clock runs ahead in these tests; the server's clock follows it
  const follow = async () => { clock = (await time.latest()) * 1000; };

  it("takes a deal from agreement to payment signed ahead, opens it when the tokens arrive, and settles it", async () => {
    await follow();
    const sPayer = await register(payer, "u-buyer");
    const sPayee = await register(payee, "u-seller");
    const deal = await ok("POST", "/v1/deals", { orderId: "order-1", payerId: "u-buyer", payeeId: "u-seller", amount: "10000", metadata: { title: "Narration, 3 minutes" } }, API_KEY);
    expect(deal).to.include({ status: "awaiting_offer", amount: "10000.0", fee: "101.0", payer: payer.address, payee: payee.address });

    // the seller agrees (one signature, no gas)
    let v = await ok("GET", `/me/deals/${deal.id}`, null, sPayee);
    expect(v.actions).to.deep.equal(["offer"]);
    const offer = await ok("POST", `/me/deals/${deal.id}/prepare`, { step: "offer" }, sPayee);
    v = await ok("POST", `/me/deals/${deal.id}/offer`, { signature: await sign(payee, offer.typedData) }, sPayee);
    expect(v.status).to.equal("offered");

    // the buyer has no tokens yet: the payment is signed ahead and kept
    const pay = await ok("POST", `/me/deals/${deal.id}/prepare`, { step: "pay" }, sPayer);
    expect(pay.hint.kind).to.equal("escrow");
    expect(pay.validBefore - (await time.latest())).to.be.within(3 * DAY - 5, 3 * DAY + 5);
    const paid = await ok("POST", `/me/deals/${deal.id}/pay`, { validBefore: pay.validBefore, signature: await sign(payer, pay.typedData) }, sPayer);
    expect(paid.reserved).to.equal(true);
    expect(paid.deal.actions).to.deep.equal(["cancelReservation"]);
    await settle();
    expect((await market.deal(deal.id)).status).to.equal("reserved");

    // the tokens arrive: the next round opens the deal
    await token.mint(payer.address, yen(10000));
    const r = await settle();
    expect(r.reserved.opened).to.deep.equal([deal.id]);
    await settle();
    const funded = await market.deal(deal.id);
    expect(funded.status).to.equal("funded");
    expect(types()).to.include.members(["deal.offered", "deal.reserved", "deal.funded"]);

    // steps signed by the users, sent by the relay
    await userSdk(payee, sPayee).deliver(funded.chainDealId, ethers.id("the file"));
    await settle();
    expect((await market.deal(deal.id)).status).to.equal("delivered");
    v = await ok("GET", `/me/deals/${deal.id}`, null, sPayer);
    expect(v.actions).to.include("release");
    await userSdk(payer, sPayer).release(funded.chainDealId);
    await settle();
    const closed = await market.deal(deal.id);
    expect(closed.status).to.equal("closed");
    expect(closed.closed.toPayee).to.equal("9899.0");
    expect(closed.closed.fee).to.equal("101.0");
    expect(await token.balanceOf(payee.address)).to.equal(yen(9899));
    expect(types()).to.include.members(["deal.delivered", "deal.closed"]);
    // the platform's server reads the deal by its order
    expect((await ok("GET", "/v1/deals?orderId=order-1", null, API_KEY)).id).to.equal(deal.id);
  });

  it("a buyer fee on top: the payer pays price + buyer fee, the payee receives the price less the seller's fee; fees that leave the payee nothing are refused", async () => {
    await follow();
    const sPayer = await register(payer, "u-buyer");
    const sPayee = await register(payee, "u-seller");
    const deal = await ok("POST", "/v1/deals", { orderId: "order-bf", payerId: "u-buyer", payeeId: "u-seller", amount: "10000", buyerFee: "500" }, API_KEY);
    // the site's rule (1% + 1) on the price, the buyer fee on top
    expect(deal).to.include({ amount: "10500.0", price: "10000.0", buyerFee: "500.0", sellerFee: "101.0", fee: "601.0", payeeReceives: "9899.0" });
    let v = await ok("GET", `/me/deals/${deal.id}`, null, sPayer);
    expect(v).to.include({ role: "payer", amount: "10500.0", buyerFee: "500.0" });
    const offer = await ok("POST", `/me/deals/${deal.id}/prepare`, { step: "offer" }, sPayee);
    await ok("POST", `/me/deals/${deal.id}/offer`, { signature: await sign(payee, offer.typedData) }, sPayee);
    await token.mint(payer.address, yen(10500));
    const pay = await ok("POST", `/me/deals/${deal.id}/prepare`, { step: "pay" }, sPayer);
    await ok("POST", `/me/deals/${deal.id}/pay`, { validBefore: pay.validBefore, signature: await sign(payer, pay.typedData) }, sPayer);
    await settle();
    await settle();
    const funded = await market.deal(deal.id);
    expect(funded.status).to.equal("funded");
    expect(await token.balanceOf(payer.address)).to.equal(0n);
    await userSdk(payee, sPayee).deliver(funded.chainDealId, ethers.id("the file"));
    await settle();
    await userSdk(payer, sPayer).release(funded.chainDealId);
    await settle();
    const closed = await market.deal(deal.id);
    expect(closed.closed).to.include({ toPayee: "9899.0", fee: "601.0" });
    expect(await token.balanceOf(payee.address)).to.equal(yen(9899));
    // the same order again: the same deal (compared by the price, not the amount with the buyer fee)
    expect((await ok("POST", "/v1/deals", { orderId: "order-bf", payerId: "u-buyer", payeeId: "u-seller", amount: "10000", buyerFee: "500" }, API_KEY)).id).to.equal(deal.id);
    // refused, not lowered to nothing: the site's rule would take the whole price
    const tooSmall = await call("POST", "/v1/deals", { orderId: "order-small", payerId: "u-buyer", payeeId: "u-seller", amount: "1" }, API_KEY);
    expect(tooSmall.status).to.equal(400);
    expect(JSON.stringify(tooSmall.body)).to.contain("fee_too_high");
    const tooBig = await call("POST", "/v1/deals", { orderId: "order-big", payerId: "u-buyer", payeeId: "u-seller", amount: "1000", fee: "1000" }, API_KEY);
    expect(JSON.stringify(tooBig.body)).to.contain("fee_too_high");
  });

  it("does not count a deal opened on chain with the same reference but other terms as this deal's payment", async () => {
    await follow();
    const sPayer = await register(payer, "u-buyer");
    const sPayee = await register(payee, "u-seller");
    const deal = await ok("POST", "/v1/deals", { orderId: "order-spoof", payerId: "u-buyer", payeeId: "u-seller", amount: "10000" }, API_KEY);
    const offer = await ok("POST", `/me/deals/${deal.id}/prepare`, { step: "offer" }, sPayee);
    await ok("POST", `/me/deals/${deal.id}/offer`, { signature: await sign(payee, offer.typedData) }, sPayee);
    const ref = offer.typedData.message.terms.ref;

    // the buyer (who saw the reference) opens a deal of their own on the contract: the same reference, the same
    // seller, 1 token instead of 10,000. A stranger does the same with themselves as the buyer
    const terms = (amount) => ({ payee: payee.address, amount, feeRecipient: ethers.ZeroAddress, fee: 0, deliverWithin: 7 * DAY, reviewPeriod: DAY, revisionPeriod: DAY, rejects: 1, ref });
    for (const who of [payer, other]) {
      await token.mint(who.address, yen(1));
      await token.connect(who).approve(escrow.target, yen(1));
      await escrow.connect(who).open(terms(yen(1)));
    }
    await settle();
    await settle();
    const after = await market.deal(deal.id);
    expect(after.status).to.equal("offered");
    expect(after.chainDealId).to.equal(null);
    expect(types()).to.not.include("deal.funded");

    // the real payment still opens it, and it is that deal the server follows
    await token.mint(payer.address, yen(10000));
    const pay = await ok("POST", `/me/deals/${deal.id}/prepare`, { step: "pay" }, sPayer);
    await ok("POST", `/me/deals/${deal.id}/pay`, { validBefore: pay.validBefore, signature: await sign(payer, pay.typedData) }, sPayer);
    await settle();
    await settle();
    const funded = await market.deal(deal.id);
    expect(funded.status).to.equal("funded");
    expect(funded.chainDealId).to.equal("3");
    expect((await escrow.getDeal(3)).amount).to.equal(yen(10000));
  });

  it("works the same through the browser client (Yenrail.market) with a wallet that signs", async () => {
    await follow();
    const walletOf = (signer) => ({ request: (q) => (q.method === "eth_requestAccounts" || q.method === "eth_accounts" ? Promise.resolve([signer.address]) : network.provider.request(q)) });
    const client = (signer, userId) => Yenrail.market({ endpoint: base, token: () => session(userId), provider: walletOf(signer) });
    const buyer = client(payer, "u-buyer");
    const seller = client(payee, "u-seller");
    const version = (await buyer.config()).consent.version;
    expect((await buyer.registerWallet({ consent: version })).wallet).to.equal(payer.address);
    await seller.registerWallet({ consent: version });
    await token.mint(payer.address, yen(3000));
    const deal = await ok("POST", "/v1/deals", { orderId: "order-b", payerId: "u-buyer", payeeId: "u-seller", amount: "3000" }, API_KEY);
    expect((await seller.agree(deal.id)).status).to.equal("offered");
    expect((await buyer.pay(deal.id)).reserved).to.equal(false);
    await settle();
    await seller.act(deal.id, "deliver", ethers.id("file"));
    await settle();
    await buyer.act(deal.id, "release");
    await settle();
    expect((await buyer.deal(deal.id)).status).to.equal("closed");
    expect(await token.balanceOf(payee.address)).to.equal(yen(3000) - (yen(3000) / 100n + yen(1)));
    // a step that is not possible now is refused before anything is signed
    let err;
    try { await buyer.act(deal.id, "reclaim"); } catch (e) { err = e; }
    expect(err.code).to.equal("not_allowed");
  });

  it("adds the project fee fixed in the escrow to the site's fee, and the project gets 1 when the payee is paid", async () => {
    await follow();
    const walletOf = (signer) => ({ request: (q) => (q.method === "eth_requestAccounts" ? Promise.resolve([signer.address]) : network.provider.request(q)) });
    const buyer = Yenrail.market({ endpoint: base, token: () => session("u-buyer"), provider: walletOf(payer) });
    const seller = Yenrail.market({ endpoint: base, token: () => session("u-seller"), provider: walletOf(payee) });
    const version = (await buyer.config()).consent.version;
    await buyer.registerWallet({ consent: version });
    await seller.registerWallet({ consent: version });
    await token.mint(payer.address, yen(10000));
    const deal = await ok("POST", "/v1/deals", { orderId: "order-p", payerId: "u-buyer", payeeId: "u-seller", amount: "10000" }, API_KEY);
    expect(deal).to.include({ fee: "101.0", projectFee: "1.0" });
    await seller.agree(deal.id);
    await buyer.pay(deal.id);
    await settle();
    await seller.act(deal.id, "deliver", ethers.id("file"));
    await settle();
    await buyer.act(deal.id, "release");
    await settle();
    expect(await escrow.feesOwed(other.address)).to.equal(yen(1));
    expect(await escrow.feesOwed(platform.address)).to.equal(yen(100));
    expect(await token.balanceOf(payee.address)).to.equal(yen(9899));
  });

  it("with a receiving key, pays the seller at a new address for every deal, not linked on chain to the registered wallet", async () => {
    await follow();
    // the seller's passkey wallet, played by keys: a main key and a receiving branch whose public half the site gets
    const branch = ethers.HDNodeWallet.fromPhrase("test test test test test test test test test test test junk", undefined, "m/44'/60'/0'/7").deriveChild(0x80000123);
    const xpub = branch.neuter().extendedKey;
    const keyFor = (addr) => {
      if (addr.toLowerCase() === payee.address.toLowerCase()) return payee;
      for (let i = 0; i < 10; i++) if (branch.deriveChild(i).address.toLowerCase() === addr.toLowerCase()) return branch.deriveChild(i);
      return null;
    };
    const sellerWallet = {
      isPasskeyWallet: true,
      describe() {},
      request: async (q) => {
        if (q.method === "eth_requestAccounts" || q.method === "eth_accounts") return [payee.address];
        if (q.method === "yenrail_receivingKey") return xpub;
        if (q.method === "personal_sign") return payee.signMessage(ethers.toUtf8String(q.params[0]));
        if (q.method === "eth_signTypedData_v4") {
          const t = JSON.parse(q.params[1]);
          const who = t.primaryType === "Offer" ? t.message.terms.payee : t.message.actor;
          const key = keyFor(who);
          if (!key) throw new Error("not my address " + who);
          const types = Object.assign({}, t.types);
          delete types.EIP712Domain;
          return key.signTypedData(t.domain, types, t.message);
        }
        return network.provider.request(q);
      },
    };
    const buyerWallet = { request: (q) => (q.method === "eth_requestAccounts" ? Promise.resolve([payer.address]) : network.provider.request(q)) };
    const buyer = Yenrail.market({ endpoint: base, token: () => session("u-buyer"), provider: buyerWallet });
    const seller = Yenrail.market({ endpoint: base, token: () => session("u-seller"), provider: sellerWallet });
    const version = (await buyer.config()).consent.version;
    await buyer.registerWallet({ consent: version });
    await seller.registerWallet({ consent: version });
    expect((await seller.me()).receivingKey).to.equal(true);
    await token.mint(payer.address, yen(20000));

    const d1 = await ok("POST", "/v1/deals", { orderId: "order-r1", payerId: "u-buyer", payeeId: "u-seller", amount: "10000" }, API_KEY);
    const d2 = await ok("POST", "/v1/deals", { orderId: "order-r2", payerId: "u-buyer", payeeId: "u-seller", amount: "5000" }, API_KEY);
    expect(d1.payee).to.equal(branch.deriveChild(0).address);
    expect(d2.payee).to.equal(branch.deriveChild(1).address);
    expect(d1.payee).to.not.equal(payee.address);
    expect((await seller.deal(d1.id)).receiveIndex).to.equal(0);
    expect((await buyer.deal(d1.id)).receiveIndex).to.equal(undefined);

    await seller.agree(d1.id);
    await buyer.pay(d1.id);
    await settle();
    await seller.act(d1.id, "deliver", ethers.id("file"));
    await settle();
    await buyer.act(d1.id, "release");
    await settle();
    expect(await token.balanceOf(d1.payee)).to.equal(yen(9899));
    expect(await token.balanceOf(payee.address)).to.equal(0n);
    // on chain the deal names only the deal's address
    const onChain = await escrow.getDeal((await seller.deal(d1.id)).chainDealId);
    expect(onChain.payee).to.equal(d1.payee);
  });

  it("refuses a private extended key as a receiving key", async () => {
    const s = await session("u-seller");
    const xprv = ethers.HDNodeWallet.fromPhrase("test test test test test test test test test test test junk").extendedKey;
    const r = await call("POST", "/me/wallet/challenge", { receiveXpub: xprv }, s);
    expect(r.status).to.equal(400);
    expect(r.body.error.message).to.match(/public key/);
  });

  it("reminds through webhooks before the review ends and settles only after both reminders were answered", async () => {
    await follow();
    const sPayer = await register(payer, "u-buyer");
    const sPayee = await register(payee, "u-seller");
    await token.mint(payer.address, yen(5000));
    const deal = await ok("POST", "/v1/deals", { orderId: "order-2", payerId: "u-buyer", payeeId: "u-seller", amount: "5000", reviewDays: 7 }, API_KEY);
    const offer = await ok("POST", `/me/deals/${deal.id}/prepare`, { step: "offer" }, sPayee);
    await ok("POST", `/me/deals/${deal.id}/offer`, { signature: await sign(payee, offer.typedData) }, sPayee);
    const pay = await ok("POST", `/me/deals/${deal.id}/prepare`, { step: "pay" }, sPayer);
    const paid = await ok("POST", `/me/deals/${deal.id}/pay`, { validBefore: pay.validBefore, signature: await sign(payer, pay.typedData) }, sPayer);
    expect(paid.reserved).to.equal(false);
    await settle();
    const id = (await market.deal(deal.id)).chainDealId;
    await userSdk(payee, sPayee).deliver(id, ethers.id("file"));
    await settle();
    for (const days of [4.5, 6.5, 7.2]) {
      await time.increase(Math.round(days * DAY) - ((await time.latest()) - Number((await escrow.getDeal(id)).deliveredAt)));
      await follow();
      await settle();
    }
    const reminders = hooks.filter((h) => h.type === "deal.reminder");
    expect(reminders.map((h) => h.data.daysBefore)).to.deep.equal([3, 1]);
    expect(reminders[0].data).to.include({ kind: "review", to: "payer", userId: "u-buyer" });
    await settle();
    expect((await market.deal(deal.id)).status).to.equal("closed");
    expect(await token.balanceOf(payee.address)).to.equal(yen(5000) - (yen(5000) / 100n + yen(1)));
  });

  it("refuses what it should: keys, sessions, other users, terms, wallets and signatures", async () => {
    await follow();
    expect((await call("POST", "/v1/deals", {}, "wrong-key-0123456789")).status).to.equal(401);
    expect((await call("GET", "/me", null, "x.y")).status).to.equal(401);
    // consent: the current version only
    const s0 = await session("u-buyer");
    const { message } = await ok("POST", "/me/wallet/challenge", {}, s0);
    const bad = await call("POST", "/me/wallet", { address: payer.address, signature: await payer.signMessage(message), consent: "old" }, s0);
    expect(bad.body.error.code).to.equal("consent_required");
    const sPayer = await register(payer, "u-buyer");
    // a deal needs both wallets
    expect((await call("POST", "/v1/deals", { orderId: "o-x", payerId: "u-buyer", payeeId: "u-nobody", amount: "100" }, API_KEY)).body.error.code).to.equal("no_wallet");
    const sPayee = await register(payee, "u-seller");
    // one wallet, one account
    const sOther = await session("u-thief");
    const ch = await ok("POST", "/me/wallet/challenge", {}, sOther);
    expect((await call("POST", "/me/wallet", { address: payee.address, signature: await payee.signMessage(ch.message), consent: "2026-12-13" }, sOther)).body.error.code).to.equal("wallet_taken");
    // a challenge is used once; a signature over another message does not register the wallet it claims
    expect((await call("POST", "/me/wallet", { address: other.address, signature: await other.signMessage(ch.message), consent: "2026-12-13" }, sOther)).body.error.code).to.equal("expired");
    await ok("POST", "/me/wallet/challenge", {}, sOther);
    expect((await call("POST", "/me/wallet", { address: other.address, signature: await other.signMessage(ch.message), consent: "2026-12-13" }, sOther)).body.error.code).to.equal("bad_signature");

    const deal = await ok("POST", "/v1/deals", { orderId: "o-y", payerId: "u-buyer", payeeId: "u-seller", amount: "1000" }, API_KEY);
    const retry = await call("POST", "/v1/deals", { orderId: "o-y", payerId: "u-buyer", payeeId: "u-seller", amount: "1000" }, API_KEY);
    expect([retry.status, retry.body.id]).to.deep.equal([200, deal.id]); // a retry gets the same deal
    expect((await call("POST", "/v1/deals", { orderId: "o-y", payerId: "u-buyer", payeeId: "u-seller", amount: "2000" }, API_KEY)).body.error.code).to.equal("order_exists");
    // other users do not see it; the payer cannot agree for the payee
    expect((await call("GET", `/me/deals/${deal.id}`, null, sOther)).status).to.equal(404);
    expect((await call("POST", `/me/deals/${deal.id}/prepare`, { step: "offer" }, sPayer)).body.error.code).to.equal("not_allowed");
    const offer = await ok("POST", `/me/deals/${deal.id}/prepare`, { step: "offer" }, sPayee);
    expect((await call("POST", `/me/deals/${deal.id}/offer`, { signature: await sign(other, offer.typedData) }, sPayee)).body.error.code).to.equal("bad_signature");
    await ok("POST", `/me/deals/${deal.id}/offer`, { signature: await sign(payee, offer.typedData) }, sPayee);
    // a payment valid for longer than the server allows, or signed by someone else
    const pay = await ok("POST", `/me/deals/${deal.id}/prepare`, { step: "pay" }, sPayer);
    const long = Object.assign({}, pay.typedData, { message: Object.assign({}, pay.typedData.message, { validBefore: String(pay.validBefore + 10 * DAY) }) });
    expect((await call("POST", `/me/deals/${deal.id}/pay`, { validBefore: pay.validBefore + 10 * DAY, signature: await sign(payer, long) }, sPayer)).body.error.code).to.equal("bad_request");
    expect((await call("POST", `/me/deals/${deal.id}/pay`, { validBefore: pay.validBefore, signature: await sign(other, pay.typedData) }, sPayer)).body.error.code).to.equal("bad_signature");
    // reserved, then cancelled by the buyer: the tokens arriving later open nothing
    const r = await ok("POST", `/me/deals/${deal.id}/pay`, { validBefore: pay.validBefore, signature: await sign(payer, pay.typedData) }, sPayer);
    expect(r.reserved).to.equal(true);
    expect((await call("POST", `/me/deals/${deal.id}/prepare`, { step: "cancel" }, sPayee)).status).to.equal(409);
    const cancel = await ok("POST", `/me/deals/${deal.id}/prepare`, { step: "cancel" }, sPayer);
    expect((await call("DELETE", `/me/deals/${deal.id}/reservation`, { signature: await sign(other, cancel.typedData) }, sPayer)).body.error.code).to.equal("bad_signature");
    const c = await ok("DELETE", `/me/deals/${deal.id}/reservation`, { signature: await sign(payer, cancel.typedData) }, sPayer);
    expect(c.deal.status).to.equal("cancelled");
    // void on chain: the payment signature can no longer be used by anyone
    expect(await token.authorizationState(payer.address, pay.typedData.message.nonce)).to.equal(true);
    await token.mint(payer.address, yen(1000));
    await settle();
    expect((await market.deal(deal.id)).status).to.equal("cancelled");
    // the relay sends only what the signed-in user signed
    expect((await call("POST", "/me/relay", { to: other.address, data: "0x" }, sPayer)).body.error.code).to.equal("not_allowed");
    expect(types()).to.include("deal.reservation_cancelled");
    // the site cancels a deal before the money is in
    const d2 = await ok("POST", "/v1/deals", { orderId: "o-z", payerId: "u-buyer", payeeId: "u-seller", amount: "1000" }, API_KEY);
    expect((await ok("POST", `/v1/deals/${d2.id}/cancel`, {}, API_KEY)).status).to.equal("cancelled");
    expect(types()).to.include("deal.cancelled");
  });

  it("stops everyone when the terms change until they agree again, and lets a wallet change only after a wait", async () => {
    await follow();
    await register(payer, "u-buyer");
    const sPayee = await register(payee, "u-seller");
    // a new version of the terms (the same records, the server started again with new terms)
    const m2 = createMarketplace({ store: kv, apiKey: API_KEY, escrow: escrow.target, token: token.target, chainId: 31337, relayer, eip1193: network.provider, confirmations: 0, consent: { version: "2027-01-01", items: ["new"] }, now: () => clock });
    const s2 = await listen(m2.handler);
    const base1 = base;
    base = `http://127.0.0.1:${s2.address().port}`;
    expect((await ok("GET", "/me", null, sPayee)).consentCurrent).to.equal(false);
    expect((await call("POST", "/v1/deals", { orderId: "o-c", payerId: "u-buyer", payeeId: "u-seller", amount: "100" }, API_KEY)).body.error.code).to.equal("consent_required");
    expect((await call("POST", "/me/consent", { consent: "2026-12-13" }, sPayee)).body.error.code).to.equal("consent_required");
    expect((await ok("POST", "/me/consent", { consent: "2027-01-01" }, sPayee)).consentCurrent).to.equal(true);
    s2.close();
    base = base1;
    // wallet change: waits 72 hours
    const ch = await ok("POST", "/me/wallet/challenge", {}, sPayee);
    const r = await ok("POST", "/me/wallet", { address: other.address, signature: await other.signMessage(ch.message), consent: "2026-12-13" }, sPayee);
    expect(r.wallet).to.equal(payee.address);
    expect(r.pendingWallet.address).to.equal(other.address);
    expect(types()).to.include("wallet.change_requested");
    clock += 73 * 3600 * 1000;
    expect((await ok("GET", "/v1/users/u-seller", null, API_KEY)).wallet).to.equal(other.address);
  });
});
