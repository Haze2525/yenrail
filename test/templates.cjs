// The templates' own guards (what a buyer could try from the browser), and the scaffold that copies them out.
const { expect } = require("chai");
const { ethers, network } = require("hardhat");
const http = require("node:http");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const Yenrail = require("../sdk/yenrail.js");
const { xpubFromPhrase } = require("../server/receiving.cjs");
const { chainFromEnv, loadEnvFile, mainnetGuard } = require("../server/chain.cjs");

const yen = (n) => ethers.parseUnits(String(n), 18);
const PHRASE = "test test test test test test test test test test test junk";

describe("templates", () => {
  let chain, token, buyer, servers;
  const serve = async (handler) => {
    const s = http.createServer(handler);
    await new Promise((ok) => s.listen(0, "127.0.0.1", ok));
    servers.push(s);
    const base = `http://127.0.0.1:${s.address().port}`;
    return async (method, p, body, headers = {}) => {
      const r = await fetch(base + p, { method, headers: Object.assign({ "content-type": "application/json" }, headers), body: body ? JSON.stringify(body) : undefined });
      const text = await r.text();
      let j = null;
      try {
        j = JSON.parse(text);
      } catch (e) {
        j = text;
      }
      return { status: r.status, body: j };
    };
  };
  const payInvoice = async (call, id) => {
    const v = (await call("GET", "/invoice/" + id)).body;
    const sdk = Yenrail({ token: token.target, tokenName: "JPY Coin", tokenVersion: "1", decimals: 18, chainId: 31337, provider: network.provider, account: buyer.address, pollMs: 5 });
    const d = await sdk.signSplit({ splitter: v.splitter, orderId: id, payee: v.payee, amount: v.amount, fee: v.fee, feeRecipient: v.feeRecipient });
    return call("POST", "/submit", { invoiceId: id, payer: d.payer, validBefore: d.validBefore, sig: d.sig });
  };

  beforeEach(async () => {
    servers = [];
    let gas, fee;
    [buyer, gas, fee] = await ethers.getSigners();
    token = await (await ethers.getContractFactory("MockToken")).deploy();
    const splitter = await (await ethers.getContractFactory("PaySplitter")).deploy();
    await token.mint(buyer.address, yen(100000));
    chain = { provider: ethers.provider, chainId: 31337, token: token.target, tokenName: "JPY Coin", tokenVersion: "1", decimals: 18, gasWallet: gas, feeRecipient: fee.address, payeeKey: xpubFromPhrase(PHRASE), splitter: splitter.target };
  });
  afterEach(() => servers.forEach((s) => s.close()));

  it("cart: the server prices it; made-up products, quantities and duplicates are refused", async () => {
    const call = await serve(require("../templates/cart/server.cjs")(chain));
    expect((await call("POST", "/order", { lines: [{ id: "sticker", qty: 2 }, { id: "acrylic", qty: 1 }] })).body.total).to.equal("2400");
    for (const lines of [[{ id: "nothing", qty: 1 }], [{ id: "sticker", qty: 0 }], [{ id: "sticker", qty: 1.5 }], [{ id: "sticker", qty: 21 }], [{ id: "sticker", qty: 1 }, { id: "sticker", qty: 1 }], [{ id: "sticker", qty: 1, price: "1" }].map((x) => ({ ...x, qty: -1 })), []]) {
      expect((await call("POST", "/order", { lines })).status, JSON.stringify(lines)).to.equal(400);
    }
  });

  it("tip: only whole amounts within the limits", async () => {
    const call = await serve(require("../templates/tip/server.cjs")(chain));
    for (const amount of [99, 100001, 150.5, "abc", -5]) expect((await call("POST", "/order", { amount })).status).to.equal(400);
    expect((await call("POST", "/order", { amount: 500 })).status).to.equal(200);
  });

  it("credits: a payment adds its pack once, even when reported again; nobody spends what they do not have", async () => {
    const call = await serve(require("../templates/credits/server.cjs")(chain));
    const me = { "x-demo-user": "u1" };
    expect((await call("POST", "/spend", { credits: 1 }, me)).status).to.equal(402);
    const { invoice } = (await call("POST", "/order", { pack: "small" }, me)).body;
    expect((await payInvoice(call, invoice)).body.status).to.equal("paid");
    expect((await call("GET", "/balance", null, me)).body.credits).to.equal(100);
    await payInvoice(call, invoice); // the same invoice again: already paid, nothing added
    expect((await call("GET", "/balance", null, me)).body.credits).to.equal(100);
    expect((await call("GET", "/balance", null, { "x-demo-user": "u2" })).body.credits).to.equal(0);
    expect((await call("POST", "/spend", { credits: 101 }, me)).status).to.equal(402);
    expect((await call("POST", "/spend", { credits: 40 }, me)).body.credits).to.equal(60);
  });

  it("download: the file only for a paid invoice, and not for a made-up id", async () => {
    const call = await serve(require("../templates/download/server.cjs")(chain));
    const { invoice } = (await call("POST", "/order", { file: "sample-pack" })).body;
    expect((await call("GET", "/file/" + invoice)).status).to.equal(402);
    expect((await call("GET", "/file/inv_" + "0".repeat(32))).status).to.equal(404);
    await payInvoice(call, invoice);
    const got = await call("GET", "/file/" + invoice);
    expect(got.status).to.equal(200);
    expect(got.body).to.include("stands in");
  });

  it("invoice: the amount and due date are checked; the link holds only the id", async () => {
    const call = await serve(require("../templates/invoice/server.cjs")(chain));
    expect((await call("POST", "/invoices", { amount: 0 })).status).to.equal(400);
    expect((await call("POST", "/invoices", { amount: 1000, dueDays: 90 })).status).to.equal(400);
    const r = (await call("POST", "/invoices", { amount: 15000, item: "Narration", reference: "Q-1", dueDays: 14 })).body;
    expect(r.url).to.equal(`/invoice/#${r.invoice}`);
    expect(r.dueAt - Date.now()).to.be.within(14 * 86400000 - 60000, 14 * 86400000 + 60000);
    expect((await payInvoice(call, r.invoice)).body.status).to.equal("paid");
  });

  it("mainnetGuard: the servers start on Amoy and a local chain, and on a mainnet only with ALLOW_MAINNET=1", () => {
    expect(() => mainnetGuard({ CHAIN_ID: "80002" })).to.not.throw();
    expect(() => mainnetGuard({ CHAIN_ID: "31337" })).to.not.throw();
    expect(() => mainnetGuard({})).to.throw(/unaudited/);
    expect(() => mainnetGuard({ CHAIN_ID: "137", ALLOW_MAINNET: "yes" })).to.throw(/ALLOW_MAINNET=1/);
    expect(() => mainnetGuard({ CHAIN_ID: "137", ALLOW_MAINNET: "1" })).to.not.throw();
  });

  it("chainFromEnv: builds the JPYC preset, and refuses a phrase or a private key in the wrong place", () => {
    const base = { RPC_URL: "https://rpc.example", GAS_WALLET_KEY: ethers.Wallet.createRandom().privateKey, PAYEE_XPUB: xpubFromPhrase(PHRASE), FEE_RECIPIENT: buyer.address, SPLITTER: buyer.address };
    const c = chainFromEnv(base, { provider: ethers.provider });
    expect(c).to.include({ chainId: 137, token: "0xE7C3D8C9a439feDe00D2600032D5dB0Be71C3c29", tokenName: "JPY Coin", decimals: 18 });
    const bad = (over, msg) => expect(() => chainFromEnv(Object.assign({}, base, over), { provider: ethers.provider })).to.throw(msg);
    bad({ GAS_WALLET_KEY: PHRASE }, /recovery phrase/);
    bad({ PAYEE_XPUB: ethers.HDNodeWallet.createRandom().extendedKey }, /xpub/);
    bad({ RPC_URL: "" }, /RPC_URL/); // a provider given: no public nodes are added behind it
    // RPC_URL empty without a provider: the public nodes for Polygon and Amoy, in order; any other chain needs RPC_URL
    const { DEFAULT_RPC } = require("../server/rpc.cjs");
    for (const id of [137, 80002]) {
      const d = chainFromEnv(Object.assign({}, base, { RPC_URL: "", CHAIN_ID: String(id) }));
      expect(d.rpcUrl).to.equal(DEFAULT_RPC[id][0]);
      expect(d.provider.urls).to.deep.equal(DEFAULT_RPC[id]);
      d.provider.destroy();
    }
    expect(() => chainFromEnv(Object.assign({}, base, { RPC_URL: "", CHAIN_ID: "1" }))).to.throw(/RPC_URL/);
    bad({ FEE_RECIPIENT: "nope" }, /FEE_RECIPIENT/);
    bad({ PAYEE_XPUB: "", PAYEE: "" }, /PAYEE/);
    // escrow: the buyer's wallet opens the deal and the seller signs with their own, so neither is needed there
    const escrowEnv = { RPC_URL: "https://rpc.example", FEE_RECIPIENT: buyer.address, ESCROW: buyer.address };
    const e = chainFromEnv(escrowEnv, { provider: ethers.provider, gasOptional: true, payeeOptional: true });
    expect(e).to.include({ gasWallet: null, escrow: buyer.address });
    expect(() => chainFromEnv(escrowEnv, { provider: ethers.provider })).to.throw(/GAS_WALLET_KEY/);
    expect(() => chainFromEnv(Object.assign({}, escrowEnv, { GAS_WALLET_KEY: PHRASE }), { provider: ethers.provider, gasOptional: true, payeeOptional: true })).to.throw(/recovery phrase/);
  });

  it("loadEnvFile: values, quotes and comments; what is already set wins", () => {
    const f = path.join(os.tmpdir(), `ep-env-${process.pid}.env`);
    fs.writeFileSync(f, '# a comment\nEP_T_A=one   # note\nEP_T_B="two # not a comment"\nEP_T_C=\nEP_T_D=set\n');
    process.env.EP_T_D = "kept";
    loadEnvFile(f);
    expect([process.env.EP_T_A, process.env.EP_T_B, process.env.EP_T_C, process.env.EP_T_D]).to.deep.equal(["one", "two # not a comment", "", "kept"]);
    fs.unlinkSync(f);
    for (const k of ["EP_T_A", "EP_T_B", "EP_T_C", "EP_T_D"]) delete process.env[k];
  });

  it("escrow: the seller's signature is checked over the server's own terms before the buyer can pay", async () => {
    const [, , , sellerW, otherW] = await ethers.getSigners();
    const escrow = await (await ethers.getContractFactory("ServiceEscrow")).deploy(token.target, yen(100000), ethers.ZeroAddress, 0);
    const c = Object.assign({}, chain, { escrow: escrow.target });
    const store = new Map();
    const kv = { get: async (k) => store.get(k) || null, set: async (k, v) => void store.set(k, JSON.parse(JSON.stringify(v))), list: async (p) => [...store].filter(([k]) => k.startsWith(p)).map(([, v]) => v) };
    const paid = [];
    const KEY = "seller-key-for-the-test-0123";
    const call = await serve(require("../templates/escrow/server.cjs")(c, { seller: sellerW.address, sellerToken: KEY, store: kv, onPaid: (o) => paid.push(o.orderId) }));
    const auth = { authorization: "Bearer " + KEY };
    const sdk = (who) => Yenrail({ contract: escrow.target, token: token.target, tokenName: "JPY Coin", tokenVersion: "1", decimals: 18, chainId: 31337, provider: network.provider, account: who.address, pollMs: 5 });

    // the buyer picks a work; a made-up work, a bad payer or the seller themselves is refused
    expect((await call("POST", "/order", { work: "nope", payer: buyer.address })).status).to.equal(400);
    expect((await call("POST", "/order", { work: "narration", payer: "me" })).status).to.equal(400);
    expect((await call("POST", "/order", { work: "narration", payer: sellerW.address })).status).to.equal(400);
    const order = (await call("POST", "/order", { work: "narration", payer: buyer.address, amount: "1", seller: otherW.address })).body;
    expect(order).to.include({ amount: "10000", fee: "50", payee: sellerW.address, payer: buyer.address, offer: null });

    // the seller's page needs the key
    expect((await call("GET", "/seller/orders")).status).to.equal(401);
    expect((await call("GET", "/seller/orders", null, { authorization: "Bearer " + KEY.slice(1) + "x" })).status).to.equal(401);
    expect((await call("GET", "/seller/orders", null, auth)).body.data.map((x) => x.orderId)).to.deep.equal([order.orderId]);

    // a signature by another wallet, or over other terms, is refused; the seller's own over these terms is kept
    const byOther = await sdk(otherW).signOffer({ payer: buyer.address, terms: Object.assign({}, order, { payee: otherW.address }) });
    expect((await call("POST", "/seller/offer", { orderId: order.orderId, offerDeadline: byOther.offerDeadline, offerSig: byOther.offerSig }, auth)).body.error.code).to.equal("bad_signature");
    const cheaper = await sdk(sellerW).signOffer({ payer: buyer.address, terms: Object.assign({}, order, { amount: "9000" }) });
    expect((await call("POST", "/seller/offer", { orderId: order.orderId, offerDeadline: cheaper.offerDeadline, offerSig: cheaper.offerSig }, auth)).body.error.code).to.equal("bad_signature");
    const tooLong = await sdk(sellerW).signOffer({ payer: buyer.address, terms: order, validDays: 60 });
    expect((await call("POST", "/seller/offer", { orderId: order.orderId, offerDeadline: tooLong.offerDeadline, offerSig: tooLong.offerSig }, auth)).body.error.code).to.equal("bad_deadline");
    const offer = await sdk(sellerW).signOffer({ payer: buyer.address, terms: order, validDays: 7 });
    expect((await call("POST", "/seller/offer", { orderId: order.orderId, offerDeadline: offer.offerDeadline, offerSig: offer.offerSig }, auth)).status).to.equal(200);

    // the buyer reads the signed terms back from the order link and pays; the server reads the chain
    const back = (await call("GET", "/order/" + order.orderId)).body.offer;
    const { dealId } = await sdk(buyer).checkout(Object.assign({}, back, { terms: Object.assign({}, back.terms, { amount: BigInt(back.terms.amount), fee: BigInt(back.terms.fee) }) }));
    expect((await call("POST", "/confirm", { orderId: order.orderId, dealId: "999" })).body.ok).to.equal(false);
    const ok = (await call("POST", "/confirm", { orderId: order.orderId, dealId })).body;
    expect(ok.ok).to.equal(true);
    expect(ok.order).to.include({ paid: true, dealId: String(dealId) });
    expect(await token.balanceOf(escrow.target)).to.equal(yen(10000));
    expect(paid).to.deep.equal([order.orderId]);
    expect((await call("POST", "/seller/offer", { orderId: order.orderId, offerDeadline: offer.offerDeadline, offerSig: offer.offerSig }, auth)).status).to.equal(409);
    expect((await call("GET", "/order/ord_" + "0".repeat(32))).status).to.equal(404);
  });

  it("init: copies a template into a new folder with no secrets and .env kept out of git", () => {
    const { main, TEMPLATES } = require("../scripts/init.cjs");
    const log = console.log;
    console.log = () => {};
    try {
      for (const name of Object.keys(TEMPLATES)) {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), `ep-init-${name}-`));
        fs.rmdirSync(dir);
        main([name, dir]);
        const server = fs.readFileSync(path.join(dir, "server.cjs"), "utf8");
        expect(server, name).to.not.match(/require\("\.\.\//);
        expect(fs.readFileSync(path.join(dir, ".gitignore"), "utf8")).to.include(".env");
        const env = fs.readFileSync(path.join(dir, ".env.example"), "utf8");
        for (const line of env.split("\n")) if (/^[A-Z_]+=/.test(line)) expect(line.replace(/\s+#.*$/, ""), line).to.match(/^[A-Z_]+=(https:\/\/|80002|3000)?$/);
        const page = fs.readFileSync(path.join(dir, "public", "index.html"), "utf8");
        expect(page).to.not.include("/dev.js");
        expect(page).to.include("'/api'");
        expect(fs.existsSync(path.join(dir, "app.cjs"))).to.equal(true);
        for (const extra of TEMPLATES[name].pages || []) expect(fs.readFileSync(path.join(dir, "public", extra), "utf8"), extra).to.include("'/api'").and.not.include("/dev.js");
        for (const f of ["server.cjs", "shop.cjs", "http-helpers.cjs", "app.cjs"]) new Function(fs.readFileSync(path.join(dir, f), "utf8").replace(/^#!.*\n/, "")); // parses
        fs.rmSync(dir, { recursive: true });
      }
    } finally {
      console.log = log;
    }
  });
});
