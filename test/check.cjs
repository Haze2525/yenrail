// `yenrail check`: a site's own server, checked from the outside the way an operator's CI would run it.
const { expect } = require("chai");
const { ethers } = require("hardhat");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const http = require("node:http");
const { createStandalone } = require("../server/standalone.cjs");
const { xpubFromPhrase } = require("../server/receiving.cjs");
const check = require("../scripts/check.cjs");
const { yen } = require("./helpers.cjs");

const KEY = "api-key-for-check-0123456789";
const PHRASE = "test test test test test test test test test test test junk";
// Hardhat's public test accounts #0 (the buyer here)
const BUYER_KEY = "0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80";

describe("yenrail check (a running server, checked from outside)", () => {
  let token, splitter, gas, project, dir, files, hook, hooks, hookStatus;
  const listen = (h) => new Promise((ok) => { const s = http.createServer(h).listen(0, "127.0.0.1", () => ok(s)); });
  const boot = async (over = {}) => {
    const env = Object.assign({
      CHAIN_ID: "31337", API_KEY: KEY, PORT: "0", STORE: "memory:", TOKEN: token.target, TOKEN_NAME: "JPY Coin", TOKEN_VERSION: "1", DECIMALS: "18",
      PAYEE_XPUB: xpubFromPhrase(PHRASE), SPLITTER: splitter.target, FEE: "1", FEE_RECIPIENT: project.address, FROM_BLOCK: "0", WATCH_MS: "50",
      WEBHOOK_URL: `http://127.0.0.1:${hook.address().port}/hook`, WEBHOOK_SECRET: "whsec_check_0123456789abcdef", ALLOW_PRIVATE_WEBHOOKS: "1",
    }, over);
    const s = await createStandalone(env, { provider: ethers.provider, gasWallet: gas, log: () => {}, exit: false });
    return { s, api: `http://127.0.0.1:${await s.start()}/pay` };
  };
  const run = (api, extra = [], io = {}) => {
    const lines = [];
    return check.main(["--api", api, "--key-file", files.key, "--buyer-key-file", files.buyer, ...extra], Object.assign({ provider: ethers.provider, log: (l) => lines.push(l), waitMs: 5000 }, io)).then((r) => Object.assign(r, { lines }));
  };

  beforeEach(async () => {
    [, , gas, project] = await ethers.getSigners();
    token = await (await ethers.getContractFactory("MockToken")).deploy();
    splitter = await (await ethers.getContractFactory("PaySplitter")).deploy();
    await token.mint(new ethers.Wallet(BUYER_KEY).address, yen(1000));
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "yenrail-check-test-"));
    files = { key: path.join(dir, "key.txt"), buyer: path.join(dir, "buyer.txt"), phrase: path.join(dir, "phrase.txt") };
    fs.writeFileSync(files.key, KEY);
    fs.writeFileSync(files.buyer, BUYER_KEY);
    fs.writeFileSync(files.phrase, PHRASE);
    hooks = [];
    hookStatus = 200;
    hook = await listen((req, res) => {
      let raw = "";
      req.on("data", (c) => (raw += c));
      req.on("end", () => { hooks.push(JSON.parse(raw)); res.statusCode = hookStatus; res.end("ok"); });
    });
  });
  afterEach(() => { hook.close(); fs.rmSync(dir, { recursive: true, force: true }); });

  it("passes every step on a working server: invoice, one signature, balances, receipt, webhook, books, refund", async () => {
    const { s, api } = await boot();
    try {
      const r = await run(api, ["--phrase", files.phrase]);
      expect(r.ok, r.lines.join("\n")).to.equal(true);
      expect(r.steps.filter((x) => x.ok === null)).to.deep.equal([]);
      expect(r.steps.map((x) => x.name)).to.include.members(["one signature pays the invoice", "the buyer paid no gas", "the payment.paid webhook reached every endpoint", "a refund of 1 reaches the buyer"]);
      expect(hooks.map((h) => h.type)).to.include("payment.paid");
    } finally {
      await s.stop();
    }
  });

  it("names the step that fails: a webhook endpoint that answers 500, a wrong key, an empty buyer", async () => {
    const { s, api } = await boot();
    try {
      hookStatus = 500;
      const r = await run(api);
      expect(r.ok).to.equal(false);
      const failed = r.steps.filter((x) => x.ok === false);
      expect(failed.map((x) => x.name)).to.deep.equal(["the payment.paid webhook reached every endpoint"]);
      expect(failed[0].detail).to.match(/\/hook/);
      // a refund that was not asked for is a skip, not a failure
      expect(r.steps.find((x) => x.name === "a refund").ok).to.equal(null);

      fs.writeFileSync(files.key, "not-the-key-0123456789");
      const wrong = await run(api);
      expect(wrong.ok).to.equal(false);
      expect(wrong.steps[0].detail).to.match(/^401/);

      fs.writeFileSync(files.key, KEY);
      fs.writeFileSync(files.buyer, ethers.Wallet.createRandom().privateKey);
      const empty = await run(api);
      expect(empty.steps.at(-1)).to.include({ name: "the test buyer holds enough", ok: false });
    } finally {
      await s.stop();
    }
  });

  it("refuses a server on a network with real money, before it makes anything", async () => {
    let made = 0;
    const fake = async (url, init) => {
      if (init && init.method === "POST") made++;
      return { status: 200, json: async () => ({ object: "shop", chainId: 137, name: "Real shop", currency: "JPYC", fee: "1" }) };
    };
    const r = await run("https://pay.example/pay", [], { fetch: fake });
    expect(r.ok).to.equal(false);
    expect(r.steps).to.have.length(1);
    expect(r.steps[0].detail).to.match(/test networks only/);
    expect(made).to.equal(0);
  });

  it("runs from the command line, like the other commands that take arguments (npx yenrail check, refund, redeem, init)", () => {
    const { spawnSync } = require("node:child_process");
    const bin = path.join(__dirname, "..", "bin", "yenrail.cjs");
    for (const cmd of ["check", "refund", "redeem"]) {
      const r = spawnSync(process.execPath, [bin, cmd], { encoding: "utf8" });
      expect(r.status, cmd).to.equal(1);
      expect(r.stderr, cmd).to.match(/^Give --api/);
    }
    const init = spawnSync(process.execPath, [bin, "init", "--list"], { encoding: "utf8" });
    expect(init.status).to.equal(0);
    expect(init.stdout).to.match(/^Templates:/);
  });

  it("prints JSON for a CI", async () => {
    const { s, api } = await boot();
    try {
      const r = await run(api, ["--json"]);
      expect(r.lines).to.have.length(1);
      const j = JSON.parse(r.lines[0]);
      expect(j).to.include({ ok: true, chainId: 31337 });
      expect(j.invoice).to.match(/^inv_/);
    } finally {
      await s.stop();
    }
  });
});
