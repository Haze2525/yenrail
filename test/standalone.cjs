// The checkout as a server of its own (server/standalone.cjs): set up from environment variables, used over HTTP by a
// shop written in any language, with the refund script and, on PostgreSQL, a standby that takes over.
const { expect } = require("chai");
const { ethers, network } = require("hardhat");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const Yenrail = require("../sdk/yenrail.js");
const { createStandalone } = require("../server/standalone.cjs");
const { chainFromEnv } = require("../server/chain.cjs");
const { xpubFromPhrase } = require("../server/receiving.cjs");
const refundScript = require("../scripts/refund.cjs");
const { yen } = require("./helpers.cjs");

const dir = () => fs.mkdtempSync(path.join(os.tmpdir(), "yenrail-"));
const PG_URL = process.env.PG_URL;
const KEY = "api-key-for-tests-0123456789";
const phrase = "test test test test test test test test test test test junk";

describe("Standalone checkout server", () => {
  let token, splitter, buyer, shop, gas, project, other;
  const envFor = (over = {}) => Object.assign({
    CHAIN_ID: "31337", API_KEY: KEY, PORT: "0", STORE: "sqlite:" + path.join(dir(), "pay.db"),
    TOKEN: token.target, TOKEN_NAME: "JPY Coin", TOKEN_VERSION: "1", DECIMALS: "18",
    PAYEE_XPUB: xpubFromPhrase(phrase), SPLITTER: splitter.target, FEE: "1", FEE_RECIPIENT: project.address,
    PAY_ORIGINS: "https://shop.example", SHOP_NAME: "Test shop", ISSUER_NAME: "Example K.K.", ISSUER_REGISTRATION_NUMBER: "T1234567890123", FROM_BLOCK: "0", WATCH_MS: "50",
  }, over);
  const boot = async (over) => {
    const logs = [];
    const s = await createStandalone(envFor(over), { provider: ethers.provider, gasWallet: gas, log: (row) => logs.push(row), exit: false });
    const port = await s.start();
    return { s, logs, base: `http://127.0.0.1:${port}` };
  };
  const api = (base, method, p, data, headers = {}) => fetch(base + "/pay/v1" + p, { method, headers: Object.assign({ authorization: "Bearer " + KEY, "content-type": "application/json" }, headers), body: data ? JSON.stringify(data) : undefined });
  // what the pay button does in the buyer's browser, against the public routes
  async function payInBrowser(base, id, signer = buyer) {
    const v = await (await fetch(`${base}/pay/invoice/${id}`, { headers: { origin: "https://shop.example" } })).json();
    const d = await Yenrail({ token: v.token, tokenName: v.tokenName, tokenVersion: v.tokenVersion, decimals: v.decimals, chainId: v.chainId, provider: network.provider, account: signer.address, pollMs: 5 }).signSplit({ splitter: v.splitter, orderId: id, payee: v.payee, amount: v.amount, fee: v.fee, feeRecipient: v.feeRecipient });
    const r = await fetch(`${base}/pay/submit`, { method: "POST", headers: { "content-type": "application/json", origin: "https://shop.example" }, body: JSON.stringify({ invoiceId: id, payer: d.payer, validBefore: d.validBefore, sig: d.sig }) });
    return r.json();
  }

  beforeEach(async () => {
    [buyer, shop, gas, project, other] = await ethers.getSigners();
    token = await (await ethers.getContractFactory("MockToken")).deploy();
    splitter = await (await ethers.getContractFactory("PaySplitter")).deploy();
    await token.mint(buyer.address, yen(100000));
  });

  it("a shop in any language: an invoice over HTTP, the pay button's calls from the shop's origin, the SDK file, the receipt, and the refund script", async () => {
    const { s, logs, base } = await boot();
    try {
      expect(s.config).to.include({ chainId: 31337, mount: "/pay", store: "sqlite", receiving: "per_order", fee: "1", gasWallet: gas.address });
      const inv = await (await api(base, "POST", "/invoices", { amount: "1200", orderId: "A-1", taxRate: 10 }, { "idempotency-key": "A-1" })).json();
      expect(inv).to.include({ object: "payment", status: "open", amount: "1200", orderId: "A-1" });
      const paid = await payInBrowser(base, inv.id);
      expect(paid.status).to.equal("paid");
      expect(await (await api(base, "GET", "/payments/" + inv.id)).json()).to.include({ status: "paid", net: "1199", payer: buyer.address });
      // the SDK for the shop's page, readable from any site
      const sdk = await fetch(base + "/sdk/yenrail.js");
      expect(sdk.status).to.equal(200);
      expect(sdk.headers.get("content-type")).to.include("javascript");
      expect(sdk.headers.get("access-control-allow-origin")).to.equal("*");
      expect(await sdk.text()).to.include("checkoutButton");
      expect(await (await fetch(`${base}/pay/invoice/${inv.id}/receipt`)).text()).to.include("適格簡易請求書").and.include("Example K.K.");
      expect(await (await fetch(base + "/readyz")).json()).to.deep.equal({ ok: true });
      expect((await (await api(base, "GET", "/shop")).json())).to.include({ name: "Test shop", receiving: "per_order", fee: "1" });
      expect((await fetch(base + "/nothing")).status).to.equal(404);
      expect((await fetch(base + "/pay/v1/shop")).status).to.equal(401);

      // the refund script on the owner's machine: the phrase finds the key of the address that was paid
      const files = dir();
      fs.writeFileSync(path.join(files, "api.txt"), KEY + "\n");
      fs.writeFileSync(path.join(files, "phrase.txt"), phrase + "\n");
      const said = [];
      const io = { fetch, log: (m) => said.push(m) };
      const common = ["--api", base + "/pay", "--key-file", path.join(files, "api.txt")];
      expect(await refundScript.main([...common, "--payment", inv.id, "--amount", "500", "--dry-run"], io)).to.equal(null);
      expect((await (await api(base, "GET", "/refunds")).json()).total).to.equal(0);
      const before = await token.balanceOf(buyer.address);
      const done = await refundScript.main([...common, "--payment", inv.id, "--amount", "500", "--reason", "Half back", "--phrase", path.join(files, "phrase.txt")], io);
      expect(done).to.include({ status: "refunded", amount: "500" });
      expect((await token.balanceOf(buyer.address)) - before).to.equal(yen(500));
      expect(said.join("\n")).to.include("Sent: " + done.txHash);
      // from another wallet of the shop, by its key
      const treasury = ethers.Wallet.createRandom();
      await token.mint(treasury.address, yen(1000));
      fs.writeFileSync(path.join(files, "key.txt"), treasury.privateKey + "\n");
      const rest = await refundScript.main([...common, "--payment", inv.id, "--wallet-key", path.join(files, "key.txt")], io);
      expect(rest).to.include({ status: "refunded", amount: "700", from: treasury.address });
      expect((await (await api(base, "GET", "/payments/" + inv.id)).json()).refunded).to.equal("1200");
      let err = null;
      await refundScript.main([...common, "--payment", inv.id, "--phrase", path.join(files, "phrase.txt")], io).catch((e) => (err = e));
      expect(err.message).to.include("400");

      // the log: one line per request, with no client address and no query string
      const lines = logs.filter((l) => l.msg === "request");
      expect(lines.length).to.be.greaterThan(5);
      for (const l of lines) expect(Object.keys(l).sort()).to.deep.equal(["level", "method", "ms", "msg", "path", "status"]);
      expect(JSON.stringify(logs)).to.not.include("127.0.0.1").and.not.include(KEY);
    } finally {
      await s.stop();
    }
  });

  it("screening: a wallet on the list, or one the screening service refuses, cannot pay; no answer from the service refuses too", async () => {
    const d = dir();
    const listed = ethers.Wallet.createRandom();
    const flagged = ethers.Wallet.createRandom();
    const file = path.join(d, "deny.txt");
    fs.writeFileSync(file, "# frozen\n" + listed.address + "  # a note\nnot-an-address\n");
    let up = true;
    const asked = [];
    const svc = require("node:http").createServer((req, res) => {
      let raw = "";
      req.on("data", (c) => (raw += c));
      req.on("end", () => {
        const a = JSON.parse(raw).address;
        asked.push(a);
        res.statusCode = up ? 200 : 500;
        res.setHeader("content-type", "application/json");
        res.end(JSON.stringify({ refuse: a === flagged.address.toLowerCase() }));
      });
    });
    await new Promise((ok) => svc.listen(0, "127.0.0.1", ok));
    const { s, base } = await boot({ DENYLIST_FILE: file, SCREEN_URL: `http://127.0.0.1:${svc.address().port}/screen` });
    const tryPay = async (signer) => {
      await token.mint(signer.address, yen(5000));
      const inv = await (await api(base, "POST", "/invoices", { amount: "100" })).json();
      const v = await (await fetch(`${base}/pay/invoice/${inv.id}`)).json();
      const typed = { domain: { name: v.tokenName, version: v.tokenVersion, chainId: v.chainId, verifyingContract: v.token }, types: { ReceiveWithAuthorization: require("./helpers.cjs").AUTH } };
      const validBefore = (await ethers.provider.getBlock("latest")).timestamp + 600;
      const nonce = ethers.keccak256(ethers.AbiCoder.defaultAbiCoder().encode(["address", "bytes32", "address", "uint256"], [v.payee, ethers.id(inv.id), v.feeRecipient, yen(1)]));
      const sig = ethers.Signature.from(await signer.signTypedData(typed.domain, typed.types, { from: signer.address, to: v.splitter, value: yen(100), validAfter: 0, validBefore, nonce }));
      const r = await fetch(`${base}/pay/submit`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ invoiceId: inv.id, payer: signer.address, validBefore: String(validBefore), sig: { v: sig.v, r: sig.r, s: sig.s } }) });
      const j = await r.json();
      return j.error ? j.error.code : j.status;
    };
    try {
      const fine = ethers.Wallet.createRandom();
      expect(await tryPay(fine)).to.equal("paid");
      expect(await tryPay(listed)).to.equal("refused");
      expect(asked).to.not.include(listed.address.toLowerCase()); // the list answers first; the service is not asked
      expect(await tryPay(flagged)).to.equal("refused");
      // the list is read again when the file changes
      const late = ethers.Wallet.createRandom();
      fs.writeFileSync(file, late.address + "\n");
      fs.utimesSync(file, new Date(), new Date(Date.now() + 5000));
      expect(await tryPay(late)).to.equal("refused");
      // the service is down: nobody is waved through
      up = false;
      expect(await tryPay(ethers.Wallet.createRandom())).to.equal("refused");
    } finally {
      await s.stop();
      svc.close();
    }
    let e = null;
    await createStandalone(envFor({ DENYLIST_FILE: path.join(d, "missing.txt") }), { provider: ethers.provider, gasWallet: gas, log: () => {} }).catch((x) => (e = x));
    expect(e.message).to.match(/DENYLIST_FILE/);
  });

  it("refuses to start with a key missing or in the wrong place, and says which", async () => {
    const fails = async (over, msg) => {
      let e = null;
      await createStandalone(envFor(over), { provider: ethers.provider, gasWallet: gas, log: () => {} }).catch((x) => (e = x));
      expect(e && e.message, JSON.stringify(over)).to.match(msg);
    };
    await fails({ API_KEY: "" }, /API_KEY/);
    await fails({ API_KEY: "short" }, /API_KEY/);
    await fails({ PAYEE_XPUB: "", PAYEE: "" }, /PAYEE_XPUB/);
    await fails({ PAYEE_XPUB: "xprv9s21ZrQH143K3QTDL4LXw2F7HEK3wJUD2nW2nRk4stbPy6cq3jPPqjiChkVvvNKmPGJxWUtg6LnF5kejMRNNU3TGtRBeJgk33yuGBxrMPHi" }, /xpub/);
    await fails({ FEE: "1", SPLITTER: "" }, /FEE needs SPLITTER/);
    await fails({ WEBHOOK_URL: "https://shop.example/hook" }, /WEBHOOK_SECRET/);
    await fails({ STORE: "mysql://x" }, /STORE must be/);
    await fails({ ISSUER_REGISTRATION_NUMBER: "123" }, /13 digits/);
    // secrets may come from files (a mounted secret), and several nodes make a provider that falls back
    const d = dir();
    fs.writeFileSync(path.join(d, "api"), KEY + "\n");
    const s = await createStandalone(envFor({ API_KEY: "", API_KEY_FILE: path.join(d, "api") }), { provider: ethers.provider, gasWallet: gas, log: () => {} });
    await s.stop();
    const c = chainFromEnv({ RPC_URL: "https://a.example, https://b.example", GAS_WALLET_KEY: "0x" + "11".repeat(32), PAYEE: shop.address }, { feeOptional: true });
    expect(c.provider).to.be.instanceOf(require("../server/rpc.cjs").FailoverProvider);
    expect(c.rpcUrl).to.equal("https://a.example");
    expect(() => chainFromEnv({ RPC_URL: "https://a.example", GAS_WALLET_KEY: "not-a-key", PAYEE: shop.address }, { feeOptional: true })).to.throw(/not a private key/);
  });

  (PG_URL ? it : it.skip)("on PostgreSQL: one server serves, the standby answers only /healthz, and it takes over with everything when the first stops", async () => {
    const table = "yenrail_test_" + Math.random().toString(36).slice(2, 10);
    const over = { STORE: PG_URL, PG_TABLE: table, LEADER_NAME: table, LEADER_RETRY_MS: "30" };
    const a = await boot(over);
    const b = await boot(over);
    try {
      await a.s.leading;
      expect(a.s.isActive()).to.equal(true);
      await new Promise((ok) => setTimeout(ok, 120));
      expect(b.s.isActive()).to.equal(false);
      expect(await (await fetch(b.base + "/healthz")).json()).to.deep.equal({ ok: true, standby: true });
      expect((await fetch(b.base + "/readyz")).status).to.equal(503);
      const refused = await api(b.base, "POST", "/invoices", { amount: "100" });
      expect(refused.status).to.equal(503);
      expect((await refused.json()).error.code).to.equal("standby");

      const inv = await (await api(a.base, "POST", "/invoices", { amount: "1200", orderId: "A-1" })).json();
      await payInBrowser(a.base, inv.id);
      const open = await (await api(a.base, "POST", "/invoices", { amount: "300", orderId: "A-2" })).json();
      await a.s.stop();
      await b.s.leading;
      expect(b.s.isActive()).to.equal(true);
      expect((await fetch(b.base + "/readyz")).status).to.equal(200);
      const list = await (await api(b.base, "GET", "/payments?limit=100")).json();
      expect(list.data.map((p) => [p.orderId, p.status]).sort()).to.deep.equal([["A-1", "paid"], ["A-2", "open"]]);
      // the standby goes on from the same counter: a new invoice gets a new address
      const next = await (await api(b.base, "POST", "/invoices", { amount: "100" })).json();
      const payees = await Promise.all([inv.id, open.id, next.id].map(async (id) => (await (await fetch(`${b.base}/pay/invoice/${id}`)).json()).payee));
      expect(new Set(payees).size).to.equal(3);
      expect((await payInBrowser(b.base, open.id)).status).to.equal("paid");
    } finally {
      await a.s.stop();
      await b.s.stop();
      const pool = new (require("pg").Pool)({ connectionString: PG_URL });
      await pool.query(`DROP TABLE IF EXISTS ${table}`);
      await pool.end();
    }
  });
});
