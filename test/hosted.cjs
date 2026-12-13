// The hosted service (server/hosted.cjs): passkey sign-in checked on the server (server/webauthn.cjs), accounts and
// organizations, roles and invitations, API keys, the plan paid per member in JPYC, and what stops when it is not paid.
const { expect } = require("chai");
const { ethers, network } = require("hardhat");
const http = require("node:http");
const Yenrail = require("../sdk/yenrail.js");
const W = require("../server/webauthn.cjs");
const { createHosted, privateIp, MONTH } = require("../server/hosted.cjs");
const { memoryKv } = require("../server/kv.cjs");
const { sqliteKv } = require("../server/kv-sqlite.cjs");
const { postgresKv } = require("../server/kv-postgres.cjs");
const os = require("node:os");
const fs = require("node:fs");
const path = require("node:path");
// The whole hosted service runs on each store it takes in production: memory, SQLite, and PostgreSQL (when PG_URL is set).
const PG_URL = process.env.PG_URL;
let pgPool = null;
const HOSTED_STORES = {
  memory: async () => ({ kv: memoryKv(), close: async () => {} }),
  sqlite: async () => {
    const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "yenrail-hosted-")), "hosted.db");
    const kv = sqliteKv(file);
    return { kv, file, close: async () => kv.close() };
  },
  postgres: async () => {
    pgPool = pgPool || new (require("pg").Pool)({ connectionString: PG_URL, max: 5 });
    const table = "yenrail_hosted_" + Math.random().toString(36).slice(2, 10);
    const kv = postgresKv(pgPool, { table });
    await kv.init();
    return { kv, close: () => pgPool.query(`DROP TABLE ${table}`) };
  },
};
const { verifyWebhook } = require("../server/checkout.cjs");
const { softAuthenticator } = require("./soft-passkey.cjs");
const { yen } = require("./helpers.cjs");

const DAY = 86400000;
const ORIGIN = "http://localhost:4500";
const RP = "localhost";
const code = (fn) => {
  try {
    fn();
  } catch (e) {
    return e.message;
  }
  return null;
};

describe("Passkeys checked on the server", () => {
  const auth = () => softAuthenticator({ origin: ORIGIN, rpId: RP });
  const challenge = () => require("node:crypto").randomBytes(32);
  const reg = (a, ch = challenge(), tamper) => {
    const options = W.registrationOptions({ rpId: RP, rpName: "test", userId: Buffer.from("user-1"), userName: "Alice", challenge: ch });
    return { ch, credential: a.create(options, tamper) };
  };

  it("registers a passkey and signs in with it; the counter moves forward", () => {
    const a = auth();
    const { ch, credential } = reg(a);
    const saved = W.verifyRegistration({ credential, challenge: ch, origin: ORIGIN, rpId: RP });
    expect(saved).to.include({ credentialId: credential.id, alg: -7, signCount: 0 });
    for (let i = 1; i <= 2; i++) {
      const c2 = challenge();
      const r = W.verifyAuthentication({ credential: a.get(W.authenticationOptions({ rpId: RP, challenge: c2 })), challenge: c2, origin: ORIGIN, rpId: RP, saved });
      expect(r.signCount).to.equal(i);
      saved.signCount = r.signCount;
    }
  });

  it("refuses another challenge, site or origin, a person not verified, a wrong signature and a counter that went back", () => {
    const a = auth();
    const { ch, credential } = reg(a);
    const saved = W.verifyRegistration({ credential, challenge: ch, origin: ORIGIN, rpId: RP });
    const v = (tamper, over = {}) => {
      const c2 = challenge();
      const cred = a.get(W.authenticationOptions({ rpId: RP, challenge: c2 }), tamper);
      return code(() => W.verifyAuthentication(Object.assign({ credential: cred, challenge: c2, origin: ORIGIN, rpId: RP, saved }, over)));
    };
    expect(v({ challenge: Buffer.from("x".repeat(32)).toString("base64url") })).to.match(/challenge/);
    expect(v({ origin: "https://evil.example" })).to.match(/origin/);
    expect(v({ rpId: "evil.example" })).to.match(/another site/);
    expect(v({ flags: 0x01 })).to.match(/not verified/);
    expect(v({ flags: 0x04 })).to.match(/not present/);
    expect(v({ badSignature: true })).to.match(/signature/);
    expect(v({ type: "webauthn.create" })).to.match(/type/);
    expect(v({}, { saved: Object.assign({}, saved, { signCount: 50 }) })).to.match(/counter/);
    expect(v({})).to.equal(null);
    // registration: the same checks, and nothing but a well-formed answer
    expect(code(() => W.verifyRegistration({ credential: reg(a).credential, challenge: challenge(), origin: ORIGIN, rpId: RP }))).to.match(/challenge/);
    const r2 = reg(a, challenge(), { rpId: "evil.example" });
    expect(code(() => W.verifyRegistration({ credential: r2.credential, challenge: r2.ch, origin: ORIGIN, rpId: RP }))).to.match(/another site/);
    const r3 = reg(a, challenge(), { flags: 0x41 });
    expect(code(() => W.verifyRegistration({ credential: r3.credential, challenge: r3.ch, origin: ORIGIN, rpId: RP }))).to.match(/not verified/);
    const r4 = reg(a);
    r4.credential.response.attestationObject = Buffer.from([0xff, 0x00]).toString("base64url");
    expect(code(() => W.verifyRegistration({ credential: r4.credential, challenge: r4.ch, origin: ORIGIN, rpId: RP }))).to.match(/CBOR/);
  });

  it("webhooks cannot reach this machine or a private network", () => {
    for (const ip of ["127.0.0.1", "10.1.2.3", "172.16.0.1", "192.168.1.1", "169.254.169.254", "100.64.0.1", "0.0.0.0", "::1", "fd00::1", "fe80::1", "::ffff:127.0.0.1"]) expect(privateIp(ip), ip).to.equal(true);
    for (const ip of ["8.8.8.8", "1.1.1.1", "2606:4700:4700::1111"]) expect(privateIp(ip), ip).to.equal(false);
  });

  it("an address refused at the moment of sending gets nothing, and is asked about again on the retry", async () => {
    const S = require("../server/shop-api.cjs");
    let hits = 0;
    const srv = http.createServer((req, res) => {
      hits++;
      res.end("ok");
    });
    await new Promise((r) => srv.listen(0, "127.0.0.1", r));
    const url = `http://127.0.0.1:${srv.address().port}/hook`;
    let allow = false;
    const asked = [];
    const hooks = S.createWebhooks([{ url, secret: "s".repeat(20) }], { retryMs: [30], guard: async (u) => (asked.push(u), allow), log: () => {} });
    const [first] = await hooks.send({ object: "event", id: "evt_guard", type: "payment.paid", createdAt: new Date().toISOString(), data: {} });
    expect(first).to.include({ ok: false });
    expect(first.error).to.match(/refused/);
    expect(hits).to.equal(0);
    allow = true;
    for (let i = 0; i < 50 && !hits; i++) await new Promise((r) => setTimeout(r, 10));
    expect(hits).to.equal(1);
    expect(asked).to.deep.equal([url, url]);
    srv.close();
  });
});

for (const [storeName, openStore] of Object.entries(HOSTED_STORES)) (storeName === "postgres" && !PG_URL ? describe.skip : describe)(`Hosted service (${storeName})`, () => {
  let opened;
  after(async () => {
    if (pgPool) await pgPool.end();
    pgPool = null;
  });
  let token, splitter, gas, project, operator, shopWallet, shopWallet2, buyer, aliceWallet, hosted, server, base, store, clock;
  const SEAT = 500;

  // a person at a browser: their passkeys and their cookie
  function person() {
    const a = softAuthenticator({ origin: ORIGIN, rpId: RP });
    let cookie = "";
    let account = null;
    const raw = async (method, path, body, headers = {}) => {
      const r = await fetch(base + path, {
        method, headers: Object.assign({ "x-yenrail-console": "1", cookie }, account ? { "x-yenrail-account": account } : {}, body ? { "content-type": "application/json" } : {}, headers),
        body: body ? JSON.stringify(body) : undefined,
      });
      const set = r.headers.get("set-cookie");
      if (set) cookie = set.split(";")[0];
      const j = await r.json().catch(() => null);
      return { status: r.status, body: j, headers: r.headers };
    };
    const ok = async (method, path, body) => {
      const r = await raw(method, path, body);
      if (r.status !== 200) throw new Error(`${method} ${path}: ${r.status} ${JSON.stringify(r.body)}`);
      return r.body;
    };
    const fails = async (method, path, body) => {
      const r = await raw(method, path, body);
      expect(r.status, `${method} ${path} should fail`).to.not.equal(200);
      return { status: r.status, code: r.body && r.body.error && r.body.error.code };
    };
    return {
      a, raw, ok, fails,
      use: (id) => (account = id),
      get cookie() {
        return cookie;
      },
      set cookie(v) {
        cookie = v;
      },
      async signUp(name) {
        const s = await ok("POST", "/auth/register/start", { name });
        return ok("POST", "/auth/register/finish", { flow: s.flow, credential: a.create(s.options) });
      },
      async signIn() {
        const s = await ok("POST", "/auth/login/start");
        return ok("POST", "/auth/login/finish", { flow: s.flow, credential: a.get(s.options) });
      },
      async reauth() {
        const s = await ok("POST", "/auth/reauth/start");
        return ok("POST", "/auth/reauth/finish", { flow: s.flow, credential: a.get(s.options) });
      },
    };
  }
  const bearer = async (key, method, path, body) => {
    const r = await fetch(base + path, { method, headers: Object.assign({ authorization: "Bearer " + key }, body ? { "content-type": "application/json" } : {}), body: body ? JSON.stringify(body) : undefined });
    return { status: r.status, body: await r.json().catch(() => null), headers: r.headers };
  };
  const sdk = (signer) => Yenrail({ token: token.target, tokenName: "JPY Coin", tokenVersion: "1", decimals: 18, chainId: 31337, provider: network.provider, account: signer.address, pollMs: 5 });
  // a buyer on the shop's own site: the pay button reads the invoice from the hosted service and sends the signature there
  async function buyerPays(accountId, invoiceId, signer = buyer) {
    const v = await (await fetch(`${base}/s/${accountId}/invoice/${invoiceId}`)).json();
    const d = await sdk(signer).signSplit({ splitter: v.splitter, orderId: invoiceId, payee: v.payee, amount: v.amount, fee: v.fee, feeRecipient: v.feeRecipient });
    const r = await fetch(`${base}/s/${accountId}/submit`, { method: "POST", headers: { "content-type": "application/json", origin: "https://shop.example" }, body: JSON.stringify({ invoiceId, payer: d.payer, validBefore: d.validBefore, sig: d.sig }) });
    return { status: r.status, body: await r.json(), cors: r.headers.get("access-control-allow-origin") };
  }
  // an owner pays the plan's invoice from their wallet, as the pay button in the console does
  async function payPlan(checkout, signer = aliceWallet) {
    const d = await sdk(signer).signDirect({ orderId: checkout.invoiceId, payee: operator.address, amount: checkout.amount });
    const r = await fetch(`${base}/billing/pay/submit`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ invoiceId: checkout.invoiceId, payer: d.payer, validBefore: d.validBefore, sig: d.transfers[0].sig }) });
    return { status: r.status, body: await r.json() };
  }

  beforeEach(async () => {
    [, gas, project, operator, shopWallet, shopWallet2, buyer, aliceWallet] = await ethers.getSigners();
    token = await (await ethers.getContractFactory("MockToken")).deploy();
    splitter = await (await ethers.getContractFactory("PaySplitter")).deploy();
    await token.mint(buyer.address, yen(100000));
    await token.mint(aliceWallet.address, yen(100000));
    clock = Date.now();
    opened = await openStore();
    store = opened.kv;
    hosted = createHosted({
      origin: ORIGIN, rpName: "test",
      chain: { provider: ethers.provider, chainId: 31337, token: token.target, tokenName: "JPY Coin", tokenVersion: "1", decimals: 18, symbol: "JPYC", splitter: splitter.target, fromBlock: 0 },
      gasWallet: gas, fee: "1", feeRecipient: project.address, walletUrl: "https://wallet.example/", store,
      billing: { payee: operator.address, seatPrice: String(SEAT), trialDays: 14, trialSeats: 3, graceDays: 7 },
      allowPrivateWebhooks: true, webhookRetryMs: [50, 100], now: () => clock,
    });
    server = http.createServer(hosted.handler);
    await new Promise((ok) => server.listen(0, "127.0.0.1", ok));
    base = `http://127.0.0.1:${server.address().port}`;
  });
  afterEach(async () => {
    server.close();
    await new Promise((ok) => setTimeout(ok, 150)); // the last webhook retries (50 and 100 ms) land before the store closes
    await opened.close();
  });

  it("sign up, out and in with a passkey; a second passkey; the last one stays; other sites cannot ask", async () => {
    const alice = person();
    const me = await alice.signUp("Alice");
    expect(me.user).to.include({ name: "Alice" });
    expect(me.user.passkeys).to.have.length(1);
    expect(me.accounts).to.deep.equal([]);
    expect(alice.cookie).to.match(/^yr_session=/);
    expect((await alice.ok("GET", "/auth/me")).user.id).to.equal(me.user.id);
    // without the console header (a form or a link on another site) nothing is answered
    expect((await alice.raw("GET", "/auth/me", null, { "x-yenrail-console": "0" })).status).to.equal(403);
    await alice.ok("POST", "/auth/logout");
    expect((await alice.fails("GET", "/auth/me")).code).to.equal("signed_out");
    expect((await alice.signIn()).user.id).to.equal(me.user.id);
    // a ceremony is used once
    const s = await alice.ok("POST", "/auth/login/start");
    const cred = alice.a.get(s.options);
    await alice.ok("POST", "/auth/login/finish", { flow: s.flow, credential: cred });
    expect((await alice.fails("POST", "/auth/login/finish", { flow: s.flow, credential: cred })).code).to.equal("flow_expired");
    // a passkey made for another site is refused
    const s2 = await alice.ok("POST", "/auth/login/start");
    expect((await alice.fails("POST", "/auth/login/finish", { flow: s2.flow, credential: alice.a.get(s2.options, { rpId: "evil.example" }) })).code).to.equal("passkey_failed");
    // a second passkey; then the first can go, the last cannot
    const add = await alice.ok("POST", "/auth/passkeys/start");
    expect(add.options.excludeCredentials).to.have.length(1);
    const two = await alice.ok("POST", "/auth/passkeys/finish", { flow: add.flow, credential: alice.a.create(add.options), passkeyName: "Phone" });
    expect(two.user.passkeys.map((p) => p.name)).to.deep.equal(["Passkey", "Phone"]);
    const one = await alice.ok("POST", "/auth/passkeys/remove", { id: two.user.passkeys[0].id });
    expect((await alice.fails("POST", "/auth/passkeys/remove", { id: one.user.passkeys[0].id })).code).to.equal("last_passkey");
    // the removed passkey no longer signs in
    const s3 = await alice.ok("POST", "/auth/login/start");
    expect((await alice.fails("POST", "/auth/login/finish", { flow: s3.flow, credential: alice.a.get(s3.options, { id: two.user.passkeys[0].id }) })).code).to.equal("unknown_passkey");
    // the console page: the dashboard with the console, under a strict content policy
    const page = await fetch(base + "/");
    expect(page.headers.get("content-security-policy")).to.match(/script-src 'nonce-[^']+'/);
    const html = await page.text();
    expect(html).to.include("YenrailDashboard").and.include('src="/static/yenrail.js"');
  });

  it("a personal account: its dashboard API from the console and with keys, buyers on the shop's own site, webhooks", async () => {
    const alice = person();
    await alice.signUp("Alice");
    const made = await alice.ok("POST", "/console/accounts", { kind: "personal", name: "Alice's voice shop", payee: shopWallet.address });
    expect((await alice.fails("POST", "/console/accounts", { kind: "personal", name: "Again", payee: shopWallet.address })).code).to.equal("has_personal");
    const acc = made.created;
    alice.use(acc);
    expect(made.accounts[0]).to.include({ id: acc, kind: "personal", role: "owner", lapsed: false, plan: "free" });
    expect(await alice.ok("GET", "/v1/shop")).to.include({ name: "Alice's voice shop", payee: shopWallet.address, access: "full", fee: "1" });
    // keys: shown once, stored as a hash, read-only can only read, revoked keys stop at once
    const full = await alice.ok("POST", "/console/keys", { kind: "full", name: "Server" });
    const read = await alice.ok("POST", "/console/keys", { kind: "read", name: "Accountant" });
    expect(full.secret).to.match(/^yr_sk_/);
    expect(read.secret).to.match(/^yr_rk_/);
    expect(JSON.stringify((await store.list("")))).to.not.include(full.secret);
    expect((await bearer(full.secret, "GET", "/v1/shop")).body).to.include({ access: "full" });
    expect((await bearer(read.secret, "GET", "/v1/shop")).body).to.include({ access: "read" });
    expect((await bearer(read.secret, "POST", "/v1/links", { amount: "100" })).status).to.equal(403);
    // a server that is not Node makes an invoice; the buyer pays on the shop's own site, through the hosted service
    const inv = (await bearer(full.secret, "POST", "/v1/invoices", { amount: "1200", orderId: "order-1", memo: "Voice pack" })).body;
    expect(inv).to.include({ status: "open", amount: "1200" });
    const pre = await fetch(`${base}/s/${acc}/submit`, { method: "OPTIONS", headers: { origin: "https://shop.example", "access-control-request-method": "POST" } });
    expect(pre.status).to.equal(204);
    expect(pre.headers.get("access-control-allow-origin")).to.equal("*");
    const paid = await buyerPays(acc, inv.id);
    expect(paid.status).to.equal(200);
    expect(paid.cors).to.equal("*");
    expect(paid.body.status).to.equal("paid");
    expect(await token.balanceOf(shopWallet.address)).to.equal(yen(1199));
    expect(await token.balanceOf(project.address)).to.equal(yen(1));
    const list = (await bearer(read.secret, "GET", "/v1/payments")).body;
    expect(list.data[0]).to.include({ id: inv.id, status: "paid", orderId: "order-1", net: "1199" });
    // the buyer's path has no API, and keys do not open other accounts' buyer paths' APIs either
    expect((await fetch(`${base}/s/${acc}/v1/shop`, { headers: { authorization: "Bearer " + full.secret } })).status).to.equal(404);
    await alice.ok("POST", "/console/keys/revoke", { id: full.key.id });
    expect((await bearer(full.secret, "GET", "/v1/shop")).status).to.equal(401);
    // webhooks: the secret is shown once, events are signed with it
    const got = [];
    const receiver = http.createServer((req, res) => {
      let raw = "";
      req.on("data", (c) => (raw += c));
      req.on("end", () => {
        got.push({ raw, sig: req.headers["yenrail-signature"] });
        res.end("ok");
      });
    });
    await new Promise((ok) => receiver.listen(0, "127.0.0.1", ok));
    const hook = await alice.ok("POST", "/console/webhooks", { url: `http://127.0.0.1:${receiver.address().port}/hook` });
    expect(hook.secret).to.match(/^whsec_/);
    await hosted.checkoutFor(await hosted.getAccount(acc)).tick(); // the first round marks where webhooks start
    const inv2 = (await alice.ok("POST", "/v1/invoices", { amount: "800", orderId: "order-2" }));
    await buyerPays(acc, inv2.id);
    await hosted.checkoutFor(await hosted.getAccount(acc)).tick();
    const t0 = Date.now();
    while (!got.some((g) => g.raw.includes(inv2.id)) && Date.now() - t0 < 5000) await new Promise((ok) => setTimeout(ok, 20));
    const ev = got.find((g) => g.raw.includes(inv2.id));
    expect(ev, "webhook for the second payment").to.exist;
    expect(verifyWebhook(ev.raw, ev.sig, hook.secret)).to.equal(true);
    expect(JSON.parse(ev.raw)).to.include({ type: "payment.paid" });
    receiver.close();
    // the audit log has every change, and who made it
    const view = await alice.ok("GET", "/console/account");
    expect(view.audit.map((x) => x.action)).to.include.members(["account.created", "key.created", "key.revoked", "webhook.added"]);
    expect(view.keys.map((k) => k.name)).to.deep.equal(["Accountant"]);
    expect(view.webhooks[0]).to.not.have.property("secret");
  });

  it("an organization: roles, invitations by link, seats, and who may do what", async () => {
    const alice = person();
    const bob = person();
    const carol = person();
    await alice.signUp("Alice");
    await bob.signUp("Bob");
    await carol.signUp("Carol");
    const org = (await alice.ok("POST", "/console/accounts", { kind: "org", name: "Studio", payee: shopWallet.address })).created;
    alice.use(org);
    let view = await alice.ok("GET", "/console/account");
    expect(view.plan).to.include({ status: "trial", seats: 3, used: 1, price: String(SEAT), currency: "JPYC" });
    // an invitation is a link; its holder signs in and joins with the role it carries
    const iv = await alice.ok("POST", "/console/invites", { role: "viewer" });
    const tokenOf = (u) => u.split("#invite=")[1];
    expect(iv.url).to.match(new RegExp(`^${ORIGIN}/#invite=`));
    const info = await bob.ok("GET", "/invites/info?token=" + tokenOf(iv.url));
    expect(info).to.include({ valid: true, role: "viewer" });
    expect(info.account.name).to.equal("Studio");
    const joined = await bob.ok("POST", "/invites/accept", { token: tokenOf(iv.url) });
    expect(joined.accounts.find((x) => x.id === org)).to.include({ role: "viewer", lapsed: false });
    expect((await carol.fails("POST", "/invites/accept", { token: tokenOf(iv.url) })).code).to.equal("bad_invite"); // used once
    // a viewer reads and makes nothing; sees no keys, invitations or audit log
    bob.use(org);
    expect(await bob.ok("GET", "/v1/shop")).to.include({ access: "read" });
    expect((await bob.fails("POST", "/v1/links", { amount: "100" })).status).to.equal(403);
    expect((await bob.fails("POST", "/console/keys", { kind: "full" })).code).to.equal("forbidden");
    const bv = await bob.ok("GET", "/console/account");
    expect(bv).to.include.keys("members");
    expect(bv.keys).to.deep.equal([]);
    expect(bv.audit).to.deep.equal([]);
    // seats: members and open invitations count
    const ivAdmin = await alice.ok("POST", "/console/invites", { role: "admin" });
    expect((await alice.fails("POST", "/console/invites", { role: "viewer" })).code).to.equal("no_seats");
    await carol.ok("POST", "/invites/accept", { token: tokenOf(ivAdmin.url) });
    carol.use(org);
    // an admin manages keys and webhooks, not owners or roles
    await carol.ok("POST", "/console/keys", { kind: "read", name: "Sheet" });
    expect((await carol.fails("POST", "/console/members/role", { userId: (await bob.ok("GET", "/auth/me")).user.id, role: "admin" })).code).to.equal("forbidden");
    view = await alice.ok("GET", "/console/account");
    const id = (name) => view.members.find((m) => m.name === name).userId;
    expect((await carol.fails("POST", "/console/members/remove", { userId: id("Alice") })).code).to.equal("forbidden");
    expect((await carol.fails("POST", "/console/account/payee", { payee: shopWallet2.address })).code).to.equal("forbidden");
    // the owner changes roles; the last owner cannot step down
    await alice.ok("POST", "/console/members/role", { userId: id("Bob"), role: "admin" });
    expect((await alice.fails("POST", "/console/members/role", { userId: id("Alice"), role: "viewer" })).code).to.equal("last_owner");
    expect(await bob.ok("GET", "/v1/shop")).to.include({ access: "full" });
    // an admin removes a viewer or admin; a member may leave
    await carol.ok("POST", "/console/members/remove", { userId: id("Bob") });
    expect((await bob.fails("GET", "/console/account")).status).to.equal(404);
    const left = await carol.ok("POST", "/console/members/remove", { userId: id("Carol") });
    expect(left.accounts.map((x) => x.id)).to.not.include(org);
    // an invitation lasts a week
    const late = await alice.ok("POST", "/console/invites", { role: "viewer" });
    clock += 8 * DAY;
    expect((await bob.fails("POST", "/invites/accept", { token: tokenOf(late.url) })).code).to.equal("bad_invite");
    view = await alice.ok("GET", "/console/account");
    expect(view.audit.map((x) => x.action)).to.include.members(["member.invited", "member.joined", "member.role", "member.removed", "member.left"]);
    expect(view.audit.find((x) => x.action === "member.role").actor.name).to.equal("Alice");
  });

  it("the plan: prorated to the day, paid in JPYC into the operator's wallet; unpaid, the team stops and the shop does not", async () => {
    const alice = person();
    const bob = person();
    await alice.signUp("Alice");
    await bob.signUp("Bob");
    const org = (await alice.ok("POST", "/console/accounts", { kind: "org", name: "Studio", payee: shopWallet.address })).created;
    alice.use(org);
    const tokenOf = (u) => u.split("#invite=")[1];
    await bob.ok("POST", "/invites/accept", { token: tokenOf((await alice.ok("POST", "/console/invites", { role: "admin" })).url) });
    bob.use(org);
    const key = (await alice.ok("POST", "/console/keys", { kind: "full", name: "Server" })).secret;
    // during the trial the trial is free: a month of 3 seats from its end
    let q = await alice.ok("POST", "/console/billing/quote", { seats: 3, months: 1 });
    expect(q).to.include({ amount: String(3 * SEAT), seats: 3, months: 1 });
    expect(q.until).to.equal(clock + 14 * DAY + MONTH);
    expect((await bob.fails("POST", "/console/billing/quote", { seats: 3, months: 1 })).code).to.equal("forbidden"); // owners only
    expect((await alice.fails("POST", "/console/billing/quote", { seats: 1, months: 1 })).code).to.equal("seats_in_use");
    // past the trial and the grace days: Bob is out, Alice (the first owner) is in, the shop keeps taking payments
    clock += 14 * DAY + 7 * DAY + 1000;
    expect((await alice.ok("GET", "/console/account")).plan.status).to.equal("lapsed");
    expect((await bob.fails("GET", "/console/account")).code).to.equal("plan_lapsed");
    expect((await bob.fails("GET", "/v1/shop")).code).to.equal("plan_lapsed");
    expect((await bob.ok("GET", "/auth/me")).accounts.find((x) => x.id === org)).to.include({ lapsed: true, plan: "lapsed" });
    expect((await alice.fails("POST", "/console/invites", { role: "viewer" })).code).to.equal("plan_lapsed");
    expect((await bearer(key, "GET", "/v1/shop")).status).to.equal(200);
    const inv = (await bearer(key, "POST", "/v1/invoices", { amount: "500" })).body;
    expect((await buyerPays(org, inv.id)).body.status).to.equal("paid");
    // Alice pays a month for 3 seats, from her wallet, straight to the operator
    const co = await alice.ok("POST", "/console/billing/checkout", { seats: 3, months: 1 });
    expect(co).to.include({ amount: String(3 * SEAT), endpoint: "/billing/pay" });
    const before = await token.balanceOf(operator.address);
    const paid = await payPlan(co);
    expect(paid.status, JSON.stringify(paid.body)).to.equal(200);
    expect(paid.body.status).to.equal("paid");
    expect((await token.balanceOf(operator.address)) - before).to.equal(yen(3 * SEAT));
    let view = await alice.ok("GET", "/console/account");
    expect(view.plan).to.include({ status: "active", seats: 3, trial: false });
    expect(view.plan.until).to.equal(clock + MONTH);
    expect(view.receipts).to.have.length(1);
    expect(view.receipts[0]).to.include({ amount: "1500", seats: 3, months: 1 });
    expect(view.audit.map((x) => x.action)).to.include("plan.paid");
    expect(await bob.ok("GET", "/v1/shop")).to.include({ access: "full" }); // back in
    // ten days in, two more seats for the 20 days left: 2 seats × 20 days
    clock += 10 * DAY;
    q = await alice.ok("POST", "/console/billing/quote", { seats: 5, months: 0 });
    expect(q.amount).to.equal(String(Math.ceil((2 * SEAT * 20) / 30)));
    expect(q.until).to.equal(view.plan.until);
    expect((await alice.fails("POST", "/console/billing/quote", { seats: 2, months: 0 })).code).to.equal("nothing_to_pay");
    // two invoices priced against the same plan, both paid: the second is not lost, it extends the plan
    const c1 = await alice.ok("POST", "/console/billing/checkout", { seats: 5, months: 0 });
    const c2 = await alice.ok("POST", "/console/billing/checkout", { seats: 3, months: 1 });
    await payPlan(c1);
    view = await alice.ok("GET", "/console/account");
    expect(view.plan).to.include({ seats: 5 });
    const until1 = view.plan.until;
    await payPlan(c2);
    view = await alice.ok("GET", "/console/account");
    expect(view.plan.seats).to.equal(5);
    expect(view.plan.until).to.equal(until1 + Math.floor((3 * (MONTH + 20 * DAY) - 3 * 20 * DAY) / 5));
    expect(view.audit.find((x) => x.action === "plan.paid").detail.how).to.equal("added to the current plan");
    // a plan paid while the server was down is applied when it comes back
    const c3 = await alice.ok("POST", "/console/billing/checkout", { seats: 5, months: 1 });
    const rec = await store.get(`p:${org}:${c3.invoiceId}`);
    await payPlan(c3);
    await store.set(`p:${org}:${c3.invoiceId}`, rec); // as if the record was not written
    const untilBefore = (await alice.ok("GET", "/console/account")).plan.until;
    await hosted.reconcile();
    expect((await alice.ok("GET", "/console/account")).plan.until).to.be.greaterThan(untilBefore);
    // personal accounts have no plan
    await alice.ok("POST", "/console/accounts", { kind: "personal", name: "Mine", payee: shopWallet2.address });
  });

  it("the shop's wallet: only an owner, after a fresh passkey; the old wallet's sales stay", async () => {
    const alice = person();
    await alice.signUp("Alice");
    const acc = (await alice.ok("POST", "/console/accounts", { kind: "personal", name: "Shop", payee: shopWallet.address })).created;
    alice.use(acc);
    const inv = await alice.ok("POST", "/v1/invoices", { amount: "1000" });
    await buyerPays(acc, inv.id);
    clock += 6 * 60000; // signed in more than five minutes ago
    expect((await alice.fails("POST", "/console/account/payee", { payee: shopWallet2.address })).code).to.equal("reauth_required");
    // nor may a passkey be added or removed without one: a copied cookie could add its holder's own and confirm with that
    expect((await alice.fails("POST", "/auth/passkeys/start")).code).to.equal("reauth_required");
    expect((await alice.fails("POST", "/auth/passkeys/remove", { id: "x" })).code).to.equal("reauth_required");
    await alice.reauth();
    const view = await alice.ok("POST", "/console/account/payee", { payee: shopWallet2.address });
    expect(view).to.include({ payee: shopWallet2.address });
    expect(view.formerPayees).to.deep.equal([shopWallet.address]);
    expect(view.payeeChange.by).to.equal("Alice");
    expect(view.audit.find((x) => x.action === "payee.changed").detail).to.deep.equal({ from: shopWallet.address, to: shopWallet2.address });
    const inv2 = await alice.ok("POST", "/v1/invoices", { amount: "300" });
    await buyerPays(acc, inv2.id);
    expect(await token.balanceOf(shopWallet2.address)).to.equal(yen(299));
    const list = await alice.ok("GET", "/v1/payments?status=paid");
    expect(list.data.map((x) => x.id)).to.deep.equal([inv2.id, inv.id]);
    expect((await alice.ok("GET", "/v1/shop")).payee).to.equal(shopWallet2.address);
  });

  it("each seller sets a key of their own: orders (or customers) get addresses of their own; earlier keys' sales stay", async () => {
    const { xpubFromPhrase } = require("../server/receiving.cjs");
    const keyA = xpubFromPhrase(ethers.Wallet.createRandom().mnemonic.phrase);
    const keyA2 = xpubFromPhrase(ethers.Wallet.createRandom().mnemonic.phrase);
    const keyB = xpubFromPhrase(ethers.Wallet.createRandom().mnemonic.phrase);
    const alice = person();
    await alice.signUp("Alice");
    const a = (await alice.ok("POST", "/console/accounts", { kind: "personal", name: "Alice's shop", payee: shopWallet.address })).created;
    alice.use(a);
    expect((await alice.fails("POST", "/console/account/payee-key", { payeeKey: ethers.HDNodeWallet.createRandom().extendedKey })).code).to.be.oneOf(["reauth_required", "bad_request"]);
    await alice.reauth();
    expect((await alice.fails("POST", "/console/account/payee-key", { payeeKey: ethers.HDNodeWallet.createRandom().extendedKey })).code).to.equal("bad_request"); // an xprv
    const view = await alice.ok("POST", "/console/account/payee-key", { payeeKey: keyA });
    expect(view).to.include({ receiving: "per_order", payeeKey: keyA });
    // a second seller on the same server, with a key of their own
    const bob = person();
    await bob.signUp("Bob");
    const b = (await bob.ok("POST", "/console/accounts", { kind: "personal", name: "Bob's shop", payee: shopWallet2.address })).created;
    bob.use(b);
    await bob.reauth();
    await bob.ok("POST", "/console/account/payee-key", { payeeKey: keyB });
    const i1 = await alice.ok("POST", "/v1/invoices", { amount: "1000", customer: "member-17" });
    const i2 = await alice.ok("POST", "/v1/invoices", { amount: "500", customer: "member-17" });
    const i3 = await alice.ok("POST", "/v1/invoices", { amount: "700" });
    const j1 = await bob.ok("POST", "/v1/invoices", { amount: "900", customer: "member-17" });
    const at = async (acc, inv) => (await (await fetch(`${base}/s/${acc}/invoice/${inv.id}`)).json()).payee;
    const [p1, p2, p3, q1] = [await at(a, i1), await at(a, i2), await at(a, i3), await at(b, j1)];
    expect(p1).to.equal(p2); // one customer, one address
    expect(p3).to.not.equal(p1);
    expect(q1).to.not.equal(p1); // another seller's key: another address, even for the same customer id
    for (const [acc, inv] of [[a, i1], [a, i2], [a, i3], [b, j1]]) expect((await buyerPays(acc, inv.id)).body.status).to.equal("paid");
    expect(await token.balanceOf(p1)).to.equal(yen(1498));
    expect(await token.balanceOf(shopWallet.address)).to.equal(0n);
    // a new key: new orders go to it; the first key's sales stay in the lists and the balance
    await alice.reauth();
    await alice.ok("POST", "/console/account/payee-key", { payeeKey: keyA2 });
    const i4 = await alice.ok("POST", "/v1/invoices", { amount: "300" });
    expect((await buyerPays(a, i4.id)).body.status).to.equal("paid");
    const list = await alice.ok("GET", "/v1/payments?status=paid");
    expect(list.data.map((x) => x.id).sort()).to.deep.equal([i1.id, i2.id, i3.id, i4.id].sort());
    expect((await alice.ok("GET", "/v1/shop")).balance).to.equal(String(1498 + 699 + 299));
    expect((await bob.ok("GET", "/v1/payments?status=paid")).data.map((x) => x.id)).to.deep.equal([j1.id]);
    // back to the one wallet
    await alice.reauth();
    const back = await alice.ok("POST", "/console/account/payee-key", { payeeKey: "" });
    expect(back.receiving).to.equal("one_address");
    expect((await alice.ok("GET", "/v1/shop")).balance).to.equal(String(1498 + 699 + 299));
  });

  it("keeps as little about people as it can: the audit log holds ids, a user can delete themselves, expired sign-ins go", async () => {
    const alice = person();
    await alice.signUp("Alice");
    const org = (await alice.ok("POST", "/console/accounts", { kind: "org", name: "Studio", payee: shopWallet.address })).created;
    alice.use(org);
    const bob = person();
    await bob.signUp("Bob");
    const inv = await alice.ok("POST", "/console/invites", { role: "viewer" });
    await bob.ok("POST", "/invites/accept", { token: new URL(inv.url).hash.split("=")[1] });
    bob.use(org);
    // nothing in the store copies a name into the log
    for (const e of (await store.list(`l:${org}:`))) expect(JSON.stringify(e)).to.not.include("Alice").and.not.include("Bob");
    let view = await alice.ok("GET", "/console/account");
    expect(view.audit.find((x) => x.action === "member.joined").actor.name).to.equal("Bob"); // looked up when shown
    expect(alice.raw).to.be.a("function");
    const signIn = await alice.raw("GET", "/auth/me");
    expect(signIn.status).to.equal(200);
    // Bob deletes himself: a fresh passkey first
    clock += 6 * 60000;
    expect((await bob.fails("POST", "/auth/delete")).code).to.equal("reauth_required");
    await bob.reauth();
    const bobId = (await bob.ok("GET", "/auth/me")).user.id;
    const bobCred = (await bob.ok("GET", "/auth/me")).user.passkeys[0].id;
    await bob.ok("POST", "/auth/delete");
    expect(await store.get("u:" + bobId)).to.equal(null);
    expect(await store.get("c:" + bobCred)).to.equal(null);
    expect((await store.list("s:")).filter((s) => s.userId === bobId)).to.deep.equal([]);
    expect((await bob.fails("GET", "/auth/me")).status).to.equal(401);
    view = await alice.ok("GET", "/console/account");
    expect(view.members.map((m) => m.name)).to.deep.equal(["Alice"]);
    expect(view.audit.find((x) => x.action === "member.joined").actor.name).to.equal(null); // the name is gone everywhere
    expect(JSON.stringify((await store.list("")))).to.not.include("Bob");
    // the last owner cannot leave a shop without one
    clock += 6 * 60000;
    await alice.reauth();
    expect((await alice.fails("POST", "/auth/delete")).code).to.equal("last_owner");
    // expired sign-ins are swept
    const old = person();
    await old.signUp("Old");
    expect((await store.list("s:")).length).to.equal(2);
    clock += 31 * DAY;
    await hosted.sweep(true);
    expect((await store.list("s:")).length).to.equal(0);
  });

  it("the session cookie is HttpOnly and SameSite=Strict, and too many sign-in attempts are slowed down", async () => {
    const r = await fetch(base + "/auth/register/start", { method: "POST", headers: { "x-yenrail-console": "1", "content-type": "application/json" }, body: JSON.stringify({ name: "X" }) });
    expect(r.headers.get("x-content-type-options")).to.equal("nosniff");
    const p = person();
    await p.signUp("Cookie");
    const s = await p.raw("POST", "/auth/login/start");
    expect(s.status).to.equal(200);
    const set = (await (async () => {
      const q = person();
      const st = await q.ok("POST", "/auth/register/start", { name: "Y" });
      const res = await fetch(base + "/auth/register/finish", { method: "POST", headers: { "x-yenrail-console": "1", "content-type": "application/json" }, body: JSON.stringify({ flow: st.flow, credential: q.a.create(st.options) }) });
      return res.headers.get("set-cookie");
    })());
    expect(set).to.include("HttpOnly").and.include("SameSite=Strict");
    // a separate server with a low limit
    const limited = createHosted({
      origin: ORIGIN, rpName: "test",
      chain: { provider: ethers.provider, chainId: 31337, token: token.target, tokenName: "JPY Coin", tokenVersion: "1", decimals: 18, symbol: "JPYC", splitter: splitter.target, fromBlock: 0 },
      gasWallet: gas, fee: "1", feeRecipient: project.address, store: memoryKv(), billing: { payee: operator.address }, rateLimit: { perMinute: 3 },
    });
    const srv = require("node:http").createServer(limited.handler);
    await new Promise((ok) => srv.listen(0, "127.0.0.1", ok));
    try {
      const codes = [];
      for (let i = 0; i < 5; i++) codes.push((await fetch(`http://127.0.0.1:${srv.address().port}/auth/login/start`, { method: "POST", headers: { "x-yenrail-console": "1" } })).status);
      expect(codes).to.deep.equal([200, 200, 200, 429, 429]);
    } finally {
      srv.close();
    }
  });

  it("after a leak: a webhook secret is changed with a day of overlap (or at once); other devices and a lost passkey's sign-ins end", async () => {
    const alice = person();
    await alice.signUp("Alice");
    const acc = (await alice.ok("POST", "/console/accounts", { kind: "personal", name: "Shop", payee: shopWallet.address })).created;
    alice.use(acc);
    const made = await alice.ok("POST", "/console/webhooks", { url: "https://hooks.example/a" });
    const rot = await alice.ok("POST", "/console/webhooks/rotate", { id: made.webhook.id });
    expect(rot.secret).to.not.equal(made.secret);
    let w = (await store.get("a:" + acc)).webhooks[0];
    expect(w.previousSecret).to.equal(made.secret);
    expect((await alice.ok("GET", "/console/account")).webhooks[0].previousUntil).to.equal(clock + DAY);
    const ck = hosted.checkoutFor(await store.get("a:" + acc));
    expect(ck).to.be.ok;
    const now = await alice.ok("POST", "/console/webhooks/rotate", { id: made.webhook.id, now: true });
    w = (await store.get("a:" + acc)).webhooks[0];
    expect(w.previousSecret).to.equal(null);
    expect(w.secret).to.equal(now.secret);
    expect((await alice.ok("GET", "/console/account")).audit.filter((x) => x.action === "webhook.rotated").length).to.equal(2);
    // a second device, then "sign out other devices"
    const laptop = person();
    laptop.a.credentials = alice.a.credentials;
    Object.assign(laptop.a, alice.a);
    await laptop.signIn();
    expect((await laptop.raw("GET", "/auth/me")).status).to.equal(200);
    await alice.ok("POST", "/auth/logout-others");
    expect((await laptop.raw("GET", "/auth/me")).status).to.equal(401);
    expect((await alice.raw("GET", "/auth/me")).status).to.equal(200);
    // a phone with its own passkey is lost: removing that passkey ends its sign-ins
    const phone = person();
    const s = await alice.ok("POST", "/auth/passkeys/start");
    const phoneCred = phone.a.create(s.options);
    const after = await alice.ok("POST", "/auth/passkeys/finish", { flow: s.flow, credential: phoneCred, passkeyName: "Phone" });
    const phoneId = after.user.passkeys.find((k) => k.name === "Phone").id;
    phone.use(acc);
    await phone.signIn();
    expect((await phone.raw("GET", "/auth/me")).status).to.equal(200);
    await alice.ok("POST", "/auth/passkeys/remove", { id: phoneId });
    expect((await phone.raw("GET", "/auth/me")).status).to.equal(401);
    expect((await alice.raw("GET", "/auth/me")).status).to.equal(200);
  });
});
