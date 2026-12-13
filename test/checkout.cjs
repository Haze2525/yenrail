// Shop checkout (server/checkout.cjs + the SDK's direct payment): invoices paid straight into the shop's wallet, no fee.
const { expect } = require("chai");
const { ethers, network } = require("hardhat");
const { time } = require("@nomicfoundation/hardhat-network-helpers");
const http = require("node:http");
const Yenrail = require("../sdk/yenrail.js");
const { createCheckout, invoiceNonce, splitNonce, PROJECT_FEE } = require("../server/checkout.cjs");
const { yen } = require("./helpers.cjs");

describe("Shop checkout (no fee, no escrow)", () => {
  let token, buyer, shop, gas, other, paidLog;
  const tokenCfg = () => ({ token: token.target, tokenName: "JPY Coin", tokenVersion: "1", decimals: 18, chainId: 31337, symbol: "JPYC" });
  const shopCheckout = (extra = {}) =>
    createCheckout(Object.assign(tokenCfg(), { payee: shop.address, provider: ethers.provider, gasWallet: gas, onPaid: (inv) => paidLog.push(inv.id) }, extra));
  const buyerSdk = (signer = buyer) => Yenrail({ token: token.target, tokenName: "JPY Coin", tokenVersion: "1", decimals: 18, chainId: 31337, provider: network.provider, account: signer.address, pollMs: 5 });
  const code = async (p) => {
    try {
      await p;
    } catch (e) {
      return e.code;
    }
    return "no_error";
  };
  const signFor = (inv, over = {}, signer = buyer) => buyerSdk(signer).signDirect(Object.assign({ orderId: inv.id, payee: shop.address, amount: inv.amount }, over));
  const submitBody = (inv, d) => ({ invoiceId: inv.id, payer: d.payer, validBefore: d.validBefore, sig: d.transfers[0].sig });

  beforeEach(async () => {
    [buyer, shop, gas, other] = await ethers.getSigners();
    token = await (await ethers.getContractFactory("MockToken")).deploy();
    await token.mint(buyer.address, yen(100000));
    paidLog = [];
  });

  it("the nonce the server expects is the one the SDK signs", async () => {
    const id = "inv_" + "ab".repeat(16);
    const d = await buyerSdk().signDirect({ orderId: id, payee: shop.address, amount: "1" });
    expect(d.transfers[0].nonce).to.equal(invoiceNonce(id));
  });

  it("gasless: the buyer signs once, the shop receives the full amount, the buyer spends no gas", async () => {
    const checkout = shopCheckout();
    const inv = await checkout.createInvoice({ amount: "1200", memo: "T-shirt" });
    const ethBefore = await ethers.provider.getBalance(buyer.address);
    const d = await signFor(inv);
    const paid = await checkout.submit(submitBody(inv, d));
    expect(paid.status).to.equal("paid");
    expect(paid.payer).to.equal(buyer.address);
    expect(await token.balanceOf(shop.address)).to.equal(yen(1200));
    expect(await token.balanceOf(buyer.address)).to.equal(yen(100000 - 1200));
    expect(await ethers.provider.getBalance(buyer.address)).to.equal(ethBefore);
    expect(paidLog).to.deep.equal([inv.id]);
    // a second submit of the same invoice changes nothing and does not call onPaid again
    expect((await checkout.submit(submitBody(inv, d))).status).to.equal("paid");
    expect(paidLog).to.deep.equal([inv.id]);
  });

  it("a signature for a smaller amount is refused and nothing moves", async () => {
    const checkout = shopCheckout();
    const inv = await checkout.createInvoice({ amount: "1200" });
    const d = await signFor(inv, { amount: "1" });
    expect(await code(checkout.submit(submitBody(inv, d)))).to.equal("rejected");
    expect((await checkout.get(inv.id)).status).to.equal("open");
    expect(await token.balanceOf(shop.address)).to.equal(0n);
  });

  it("a signature made for one invoice cannot pay another", async () => {
    const checkout = shopCheckout();
    const a = await checkout.createInvoice({ amount: "500" });
    const b = await checkout.createInvoice({ amount: "500" });
    const d = await signFor(a);
    expect(await code(checkout.submit(submitBody(b, d)))).to.equal("rejected");
    expect((await checkout.submit(submitBody(a, d))).status).to.equal("paid");
    expect((await checkout.get(b.id)).status).to.equal("open");
  });

  it("a payer field naming someone else is refused (the signature is the buyer's)", async () => {
    const checkout = shopCheckout();
    const inv = await checkout.createInvoice({ amount: "300" });
    const d = await signFor(inv);
    expect(await code(checkout.submit(Object.assign(submitBody(inv, d), { payer: other.address })))).to.equal("rejected");
  });

  it("expired invoices and screened wallets are refused", async () => {
    const screened = new Set([buyer.address.toLowerCase()]);
    const checkout = shopCheckout({ screen: async (a) => screened.has(a.toLowerCase()) });
    const inv = await checkout.createInvoice({ amount: "100" });
    expect(await code(checkout.submit(submitBody(inv, await signFor(inv))))).to.equal("refused");
    const late = await checkout.createInvoice({ amount: "100", expiresInMinutes: -1 });
    expect(await code(checkout.submit(submitBody(late, await signFor(late))))).to.equal("expired");
  });

  it("with no token named, the shop takes JPYC on Polygon and invoices last a day", async () => {
    const checkout = createCheckout({ payee: shop.address, rpcUrl: "http://127.0.0.1:1" });
    const inv = await checkout.createInvoice({ amount: "1200" });
    const view = checkout.publicView(inv);
    expect(view).to.include({ chainId: 137, symbol: "JPYC", tokenName: "JPY Coin", decimals: 18, gasless: false });
    expect(view.token).to.equal(Yenrail.token(137, "JPYC").token);
    expect(inv.expiresAt - inv.createdAt).to.equal(24 * 60 * 60 * 1000);
    expect(await code((async () => createCheckout({ payee: shop.address, chainId: 1, rpcUrl: "http://127.0.0.1:1" }))())).to.equal("bad_config"); // no JPYC preset on that chain
  });

  it("bad amounts are refused when the invoice is made", async () => {
    const checkout = shopCheckout();
    for (const amount of ["0", "-5", "abc", "1.0000000000000000001"]) expect(await code(checkout.createInvoice({ amount }))).to.equal("bad_amount");
  });

  describe("without a gas wallet (the buyer sends the transfer)", () => {
    it("the buyer's own transaction pays the invoice", async () => {
      const checkout = shopCheckout({ gasWallet: undefined });
      const inv = await checkout.createInvoice({ amount: "800" });
      const sdk = buyerSdk();
      const { txHashes } = await sdk.submitDirect(await signFor(inv));
      expect(await code(checkout.submit({ invoiceId: inv.id }))).to.equal("no_gas_wallet");
      const paid = await checkout.confirm({ invoiceId: inv.id, txHash: txHashes[0] });
      expect(paid.status).to.equal("paid");
      expect(await token.balanceOf(shop.address)).to.equal(yen(800));
      expect(paidLog).to.deep.equal([inv.id]);
    });

    it("one payment cannot be reported for a second invoice of the same amount", async () => {
      const checkout = shopCheckout({ gasWallet: undefined });
      const a = await checkout.createInvoice({ amount: "800" });
      const b = await checkout.createInvoice({ amount: "800" });
      const { txHashes } = await buyerSdk().submitDirect(await signFor(a));
      expect(await code(checkout.confirm({ invoiceId: b.id, txHash: txHashes[0] }))).to.equal("not_paid");
      expect((await checkout.confirm({ invoiceId: a.id, txHash: txHashes[0] })).status).to.equal("paid");
    });

    it("a plain transfer to the shop does not count as paying an invoice", async () => {
      const checkout = shopCheckout({ gasWallet: undefined });
      const inv = await checkout.createInvoice({ amount: "800" });
      const tx = await token.connect(buyer).transfer(shop.address, yen(800));
      expect(await code(checkout.confirm({ invoiceId: inv.id, txHash: tx.hash }))).to.equal("not_paid");
    });

    it("waits for the configured confirmations", async () => {
      const checkout = shopCheckout({ gasWallet: undefined, confirmations: 3 });
      const inv = await checkout.createInvoice({ amount: "50" });
      const { txHashes } = await buyerSdk().submitDirect(await signFor(inv));
      expect(await code(checkout.confirm({ invoiceId: inv.id, txHash: txHashes[0] }))).to.equal("pending");
      await network.provider.send("hardhat_mine", ["0x2"]);
      expect((await checkout.confirm({ invoiceId: inv.id, txHash: txHashes[0] })).status).to.equal("paid");
    });
  });

  it("HTTP handler: the browser sees what it needs to sign and nothing else", async () => {
    const checkout = shopCheckout();
    const inv = await checkout.createInvoice({ amount: "1200", orderId: "secret-order-7" });
    const server = http.createServer((req, res) => {
      req.url = req.url.replace(/^\/pay/, "");
      checkout.handler(req, res);
    });
    await new Promise((r) => server.listen(0, "127.0.0.1", r));
    const base = `http://127.0.0.1:${server.address().port}/pay`;
    try {
      const view = await (await fetch(`${base}/invoice/${inv.id}`)).json();
      expect(view).to.include({ id: inv.id, amount: "1200", payee: shop.address, status: "open", gasless: true, symbol: "JPYC" });
      expect(JSON.stringify(view)).to.not.include("secret-order-7");
      expect((await fetch(`${base}/invoice/inv_nope`)).status).to.equal(404);
      const d = await signFor(inv);
      const r = await fetch(`${base}/submit`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(submitBody(inv, d)) });
      expect(r.status).to.equal(200);
      expect((await r.json()).status).to.equal("paid");
      const bad = await fetch(`${base}/submit`, { method: "POST", body: "{not json" });
      expect((await bad.json()).error.code).to.equal("bad_json");
    } finally {
      server.close();
    }
  });

  describe("with a splitter: 1 JPYC per payment out of what the shop receives, still one signature", () => {
    let splitter, project;
    const feeCheckout = (extra = {}) => shopCheckout(Object.assign({ splitter: splitter.target, fee: "1", feeRecipient: project.address }, extra));
    const signSplitFor = (checkout, inv, over = {}) => {
      const v = checkout.publicView(inv);
      return buyerSdk().signSplit(Object.assign({ splitter: v.splitter, orderId: inv.id, payee: v.payee, amount: v.amount, fee: v.fee, feeRecipient: v.feeRecipient }, over));
    };
    const body = (inv, d) => ({ invoiceId: inv.id, payer: d.payer, validBefore: d.validBefore, sig: d.sig });

    beforeEach(async () => {
      project = (await ethers.getSigners())[4];
      splitter = await (await ethers.getContractFactory("PaySplitter")).deploy();
    });

    it("the SDK, the server and the contract agree on the nonce", async () => {
      const checkout = feeCheckout();
      const inv = await checkout.createInvoice({ amount: "1200" });
      const d = await signSplitFor(checkout, inv);
      expect(d.nonce).to.equal(inv.nonce);
      expect(d.nonce).to.equal(splitNonce(shop.address, inv.id, project.address, yen(1)));
      expect(d.nonce).to.equal(await splitter.nonceOf(shop.address, ethers.id(inv.id), project.address, yen(1)));
    });

    it("gasless: the buyer pays the price, the shop gets it less 1, the project gets 1", async () => {
      const checkout = feeCheckout();
      const inv = await checkout.createInvoice({ amount: "1200" });
      expect(checkout.publicView(inv)).to.include({ splitter: splitter.target, fee: "1", feeRecipient: project.address });
      const ethBefore = await ethers.provider.getBalance(buyer.address);
      const paid = await checkout.submit(body(inv, await signSplitFor(checkout, inv)));
      expect(paid).to.include({ status: "paid", payer: buyer.address, feePaid: "1" });
      expect(await token.balanceOf(shop.address)).to.equal(yen(1199));
      expect(await token.balanceOf(project.address)).to.equal(yen(1));
      expect(await token.balanceOf(buyer.address)).to.equal(yen(100000 - 1200));
      expect(await token.balanceOf(splitter.target)).to.equal(0n);
      expect(await ethers.provider.getBalance(buyer.address)).to.equal(ethBefore);
      expect(paidLog).to.deep.equal([inv.id]);
    });

    it("a signature that leaves out the fee, or pays less, is refused", async () => {
      const checkout = feeCheckout();
      const inv = await checkout.createInvoice({ amount: "1200" });
      expect(await code(checkout.submit(body(inv, await signSplitFor(checkout, inv, { fee: "0", feeRecipient: undefined }))))).to.equal("rejected");
      expect(await code(checkout.submit(body(inv, await signSplitFor(checkout, inv, { amount: "2" }))))).to.equal("rejected");
      expect(await token.balanceOf(shop.address)).to.equal(0n);
    });

    it("the buyer's own transaction: the splitter's record pays this invoice and no other", async () => {
      const checkout = feeCheckout({ gasWallet: undefined });
      const a = await checkout.createInvoice({ amount: "800" });
      const b = await checkout.createInvoice({ amount: "800" });
      const { txHash } = await buyerSdk().submitSplit(await signSplitFor(checkout, a));
      expect(await code(checkout.confirm({ invoiceId: b.id, txHash }))).to.equal("not_paid");
      expect((await checkout.confirm({ invoiceId: a.id, txHash })).status).to.equal("paid");
      expect(await token.balanceOf(shop.address)).to.equal(yen(799));
    });

    it("a look-alike contract's Paid event does not count", async () => {
      const checkout = feeCheckout({ gasWallet: undefined });
      const inv = await checkout.createInvoice({ amount: "800" });
      const fake = await (await ethers.getContractFactory("PaySplitter")).deploy();
      const d = await signSplitFor(checkout, inv, { splitter: fake.target });
      const { txHash } = await buyerSdk().submitSplit(d); // real money moves, but through a contract the shop did not name
      expect(await code(checkout.confirm({ invoiceId: inv.id, txHash }))).to.equal("not_paid");
    });

    it("a frozen fee recipient: the payment still goes through and the shop gets the full amount", async () => {
      await token.setBlocked(project.address, true);
      const checkout = feeCheckout();
      const inv = await checkout.createInvoice({ amount: "500" });
      const paid = await checkout.submit(body(inv, await signSplitFor(checkout, inv)));
      expect(paid).to.include({ status: "paid", feePaid: "0" });
      expect(await token.balanceOf(shop.address)).to.equal(yen(500));
    });

    it("an invoice must be worth more than the fee; a fee needs a splitter and a recipient", async () => {
      const checkout = feeCheckout();
      expect(await code(checkout.createInvoice({ amount: "1" }))).to.equal("bad_amount");
      expect((await checkout.createInvoice({ amount: "1.5" })).amount).to.equal("1.5");
      const make = (extra) => (async () => shopCheckout(extra))();
      expect(await code(make({ fee: "1", feeRecipient: project.address }))).to.equal("bad_config");
      expect(await code(make({ splitter: splitter.target, fee: "1" }))).to.equal("bad_config");
      expect(await code(make({ splitter: "0x1234" }))).to.equal("bad_config");
    });

    it("the project fee applies to JPYC on Polygon only; a shop can set its own or none", async () => {
      expect(PROJECT_FEE).to.deep.equal({ symbol: "JPYC", amount: "5", recipient: "0xA20Ec6b08405c94c2Cd4A7846094d6e589971F8f", chains: [137], splitter: "0xe49916034ffe87Ad2F38CC651538297A2b91ED78", subscriptions: "0xE7202B97A214D82E5579272956fB80966B8E9CEc", gasStation: "https://129-203-133-221.sslip.io" });
      // a test chain: a splitter alone takes no fee, and the payment is the token's own transfer
      const none = shopCheckout({ splitter: splitter.target });
      expect(none.publicView(await none.createInvoice({ amount: "100" }))).to.include({ splitter: null, fee: null });
      const saved = { recipient: PROJECT_FEE.recipient, chains: PROJECT_FEE.chains };
      PROJECT_FEE.recipient = project.address;
      PROJECT_FEE.chains = [31337];
      try {
        const def = shopCheckout({ splitter: splitter.target });
        expect(def.publicView(await def.createInvoice({ amount: "100" }))).to.include({ splitter: splitter.target, fee: "5", feeRecipient: project.address });
        const zero = shopCheckout({ splitter: splitter.target, fee: "0" });
        expect(zero.publicView(await zero.createInvoice({ amount: "100" }))).to.include({ splitter: null, fee: null });
        const notJpyc = shopCheckout({ splitter: splitter.target, symbol: "USDC" });
        expect(notJpyc.publicView(await notJpyc.createInvoice({ amount: "100" })).fee).to.equal(null);
      } finally {
        Object.assign(PROJECT_FEE, saved);
      }
    });
  });

  describe("sign now, pay when the tokens arrive", () => {
    let poor, reservedLog;
    const body = (inv, d) => ({ invoiceId: inv.id, payer: d.payer, validBefore: d.validBefore, sig: d.transfers[0].sig });
    const reserveCheckout = (extra = {}) => shopCheckout(Object.assign({ onReserved: (inv) => reservedLog.push(inv.id) }, extra));

    beforeEach(async () => {
      poor = (await ethers.getSigners())[5]; // a wallet with no tokens yet
      reservedLog = [];
    });

    it("a buyer with no tokens signs; nothing moves; when the tokens arrive the payment runs by itself", async () => {
      const checkout = reserveCheckout();
      const inv = await checkout.createInvoice({ amount: "1200" });
      const d = await signFor(inv, { validMinutes: 600 }, poor);
      const r = await checkout.reserve(body(inv, d));
      expect(r.status).to.equal("reserved");
      expect(checkout.publicView(r)).to.include({ status: "reserved", reservable: true });
      expect(checkout.publicView(r).reservedUntil).to.be.a("number");
      expect(reservedLog).to.deep.equal([inv.id]);
      expect(paidLog).to.deep.equal([]);
      expect((await checkout.settle(inv.id)).status).to.equal("reserved"); // still no tokens
      await token.mint(poor.address, yen(1199));
      expect((await checkout.settle(inv.id)).status).to.equal("reserved"); // not enough yet
      await token.mint(poor.address, yen(1));
      await checkout.settlePending();
      const paid = await checkout.get(inv.id);
      expect(paid).to.include({ status: "paid", payer: poor.address });
      expect(paid.reservation).to.equal(null);
      expect(await token.balanceOf(shop.address)).to.equal(yen(1200));
      expect(await token.balanceOf(poor.address)).to.equal(0n);
      expect(paidLog).to.deep.equal([inv.id]);
      await checkout.settlePending(); // nothing left to do
      expect(paidLog).to.deep.equal([inv.id]);
    });

    it("if the tokens are already there, signing ahead pays at once", async () => {
      const checkout = reserveCheckout();
      const inv = await checkout.createInvoice({ amount: "300" });
      expect((await checkout.reserve(body(inv, await signFor(inv)))).status).to.equal("paid");
    });

    it("a signature for other terms, or by someone else, is refused before anything is kept", async () => {
      const checkout = reserveCheckout();
      const inv = await checkout.createInvoice({ amount: "1200" });
      const other = await checkout.createInvoice({ amount: "1200" });
      expect(await code(checkout.reserve(body(inv, await signFor(inv, { amount: "1" }, poor))))).to.equal("rejected");
      expect(await code(checkout.reserve(body(inv, await signFor(other, {}, poor))))).to.equal("rejected");
      const d = await signFor(inv, {}, poor);
      expect(await code(checkout.reserve(Object.assign(body(inv, d), { payer: buyer.address })))).to.equal("rejected");
      expect(await code(checkout.reserve(Object.assign(body(inv, d), { validBefore: d.validBefore + 999 })))).to.equal("rejected");
      expect(await code(checkout.reserve(Object.assign(body(inv, d), { validBefore: "soon" })))).to.equal("rejected");
      expect((await checkout.get(inv.id)).status).to.equal("open");
      expect(reservedLog).to.deep.equal([]);
    });

    it("a reservation lapses when the signature runs out; the invoice opens again and later tokens are not taken", async () => {
      const checkout = reserveCheckout();
      const inv = await checkout.createInvoice({ amount: "500" });
      await checkout.reserve(body(inv, await signFor(inv, { validMinutes: 10 }, poor)));
      await time.increase(11 * 60);
      await token.mint(poor.address, yen(500));
      const after = await checkout.settle(inv.id);
      expect(after).to.include({ status: "open", payer: null });
      expect(await token.balanceOf(poor.address)).to.equal(yen(500));
      expect(await code(checkout.reserve(body(inv, await signFor(inv, { validMinutes: 0.5 }, poor))))).to.equal("expired");
    });

    it("the buyer can cancel a signature made ahead; the reservation is dropped", async () => {
      const checkout = reserveCheckout();
      const inv = await checkout.createInvoice({ amount: "500" });
      await checkout.reserve(body(inv, await signFor(inv, { validMinutes: 600 }, poor)));
      const domain = { name: "JPY Coin", version: "1", chainId: 31337, verifyingContract: token.target };
      const sig = ethers.Signature.from(await poor.signTypedData(domain, { CancelAuthorization: [{ name: "authorizer", type: "address" }, { name: "nonce", type: "bytes32" }] }, { authorizer: poor.address, nonce: inv.nonce }));
      await token.cancelAuthorization(poor.address, inv.nonce, sig.v, sig.r, sig.s);
      await token.mint(poor.address, yen(500));
      expect((await checkout.settle(inv.id)).status).to.equal("open");
      expect(await token.balanceOf(poor.address)).to.equal(yen(500));
      expect(await code(checkout.reserve(body(inv, await signFor(inv, { validMinutes: 600 }, poor))))).to.equal("rejected"); // that nonce is spent
    });

    it("needs the shop's gas wallet; works through the splitter too; the HTTP look settles", async () => {
      const none = reserveCheckout({ gasWallet: undefined });
      const a = await none.createInvoice({ amount: "100" });
      expect(none.publicView(a).reservable).to.equal(false);
      expect(await code(none.reserve(body(a, await signFor(a, {}, poor))))).to.equal("no_gas_wallet");

      const project = (await ethers.getSigners())[4];
      const splitter = await (await ethers.getContractFactory("PaySplitter")).deploy();
      const checkout = reserveCheckout({ splitter: splitter.target, fee: "1", feeRecipient: project.address });
      const inv = await checkout.createInvoice({ amount: "800" });
      const v = checkout.publicView(inv);
      const d = await buyerSdk(poor).signSplit({ splitter: v.splitter, orderId: inv.id, payee: v.payee, amount: v.amount, fee: v.fee, feeRecipient: v.feeRecipient, validMinutes: 600 });
      const server = http.createServer((req, res) => {
        req.url = req.url.replace(/^\/pay/, "");
        checkout.handler(req, res);
      });
      await new Promise((r) => server.listen(0, "127.0.0.1", r));
      const base = `http://127.0.0.1:${server.address().port}/pay`;
      try {
        const r = await fetch(`${base}/reserve`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ invoiceId: inv.id, payer: d.payer, validBefore: d.validBefore, sig: d.sig }) });
        expect((await r.json()).status).to.equal("reserved");
        await token.mint(poor.address, yen(800));
        expect((await (await fetch(`${base}/invoice/${inv.id}`)).json()).status).to.equal("paid");
        expect(await token.balanceOf(shop.address)).to.equal(yen(799));
        expect(await token.balanceOf(project.address)).to.equal(yen(1));
      } finally {
        server.close();
      }
    });
  });

  it("the SDK works without an escrow contract for direct payment, and says so for escrow calls", async () => {
    const sdk = buyerSdk();
    expect(await sdk.balance()).to.equal("100000");
    expect(await code(sdk.getDeal(1))).to.equal("bad_config");
  });
});
