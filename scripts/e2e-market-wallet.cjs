// The marketplace with the passkey wallet in a real browser, seller side: the seller registers on a site's page (the
// wallet hands the site a receiving key), agrees to a deal and delivers, each signed in the wallet's popup by the
// deal's own address; the buyer pays and confirms from a script. Checks that the seller is paid at a new address
// per deal, that nothing reaches the registered wallet, and that the chain names only the deal's address.
// Screenshots: reports/market-wallet/.
//
//   PLAYWRIGHT=<path to playwright> CHROME=<path to chrome> node scripts/e2e-market-wallet.cjs
"use strict";
const fs = require("node:fs");
const http = require("node:http");
const path = require("node:path");
const { spawn } = require("node:child_process");
const { ethers } = require("ethers");
const Yenrail = require("../sdk/yenrail.js");

const ROOT = path.join(__dirname, "..");
const CHAIN_PORT = 8572;
const MARKET_PORT = 18796;
const SITE_PORT = 18797;
const WALLET_PORT = 18798;
const KEY = "e2e-market-wallet-key-0123456789";
const OUT = path.join(ROOT, "reports", "market-wallet");
const KEYS = ["0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80", "0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d"];
const sleep = (ms) => new Promise((ok) => setTimeout(ok, ms));
const E = (n) => ethers.parseUnits(String(n), 18);
const log = (...a) => {
  console.log(...a);
  fs.appendFileSync(path.join(OUT, "e2e.log"), a.join(" ") + "\n");
};

async function main() {
  const { chromium } = require(process.env.PLAYWRIGHT || "playwright");
  fs.mkdirSync(OUT, { recursive: true });
  fs.writeFileSync(path.join(OUT, "e2e.log"), "");
  const procs = [];
  const servers = [];
  let browser;
  try {
    procs.push(spawn(process.execPath, [path.join(ROOT, "node_modules/hardhat/internal/cli/cli.js"), "node", "--port", String(CHAIN_PORT)], { cwd: ROOT, stdio: "ignore" }));
    const RPC = `http://127.0.0.1:${CHAIN_PORT}`;
    const provider = new ethers.JsonRpcProvider(RPC, 31337, { staticNetwork: true, cacheTimeout: -1 });
    for (let i = 0; ; i++) {
      try { await provider.send("eth_chainId", []); break; } catch (e) { if (i > 120) throw new Error("the local chain did not start"); await sleep(500); }
    }
    const owner = new ethers.NonceManager(new ethers.Wallet(KEYS[0], provider));
    const buyerKey = new ethers.Wallet(KEYS[1], provider);
    const art = (p) => JSON.parse(fs.readFileSync(path.join(ROOT, "artifacts/contracts", p), "utf8"));
    const T = art("test/MockToken.sol/MockToken.json");
    const S = art("ServiceEscrow.sol/ServiceEscrow.json");
    const token = await new ethers.ContractFactory(T.abi, T.bytecode, owner).deploy();
    await token.waitForDeployment();
    const escrow = await new ethers.ContractFactory(S.abi, S.bytecode, owner).deploy(token.target, E(1000000), ethers.ZeroAddress, 0);
    await escrow.waitForDeployment();

    const SITE = `http://127.0.0.1:${SITE_PORT}`;
    const WALLET = `http://localhost:${WALLET_PORT}/`;
    const market = spawn(process.execPath, [path.join(ROOT, "bin/yenrail.cjs"), "market"], {
      cwd: ROOT,
      env: Object.assign({}, process.env, {
        RPC_URL: RPC, CHAIN_ID: "31337", PORT: String(MARKET_PORT), STORE: "memory:", API_KEY: KEY, GAS_WALLET_KEY: KEYS[0],
        ESCROW: escrow.target, TOKEN: token.target, TOKEN_NAME: "JPY Coin", TOKEN_VERSION: "1", DECIMALS: "18",
        FEE_RATE: "1", FEE_FIXED: "0", FEE_RECIPIENT: new ethers.Wallet(KEYS[0]).address, CONFIRMATIONS: "0", POLL_MS: "500",
        MARKET_ORIGINS: SITE, WALLET_URL: WALLET, PUBLIC_RPC_URL: `http://localhost:${WALLET_PORT}/rpc`,
      }),
      stdio: ["ignore", "ignore", "pipe"],
    });
    let marketLog = "";
    market.stderr.on("data", (b) => (marketLog += b));
    procs.push(market);
    const base = `http://127.0.0.1:${MARKET_PORT}`;
    for (let i = 0; ; i++) {
      try { if ((await fetch(base + "/healthz")).ok) break; } catch (e) { /* not yet */ }
      if (i > 120) throw new Error("the market server did not start:\n" + marketLog);
      await sleep(500);
    }
    const api = async (method, p, body) => {
      const r = await fetch(base + p, { method, headers: { "content-type": "application/json", authorization: "Bearer " + KEY }, body: body ? JSON.stringify(body) : undefined });
      const j = await r.json();
      if (!r.ok) throw new Error(p + ": " + JSON.stringify(j));
      return j;
    };
    const sessionFor = async (userId) => (await api("POST", "/v1/sessions", { userId })).token;

    // the wallet's host: the static wallet, its settings, a read-only view of the chain
    const READS = new Set(["eth_chainId", "eth_blockNumber", "eth_getBlockByNumber", "eth_call", "eth_getBalance", "eth_getTransactionReceipt", "eth_getLogs", "eth_getCode", "net_version"]);
    const FILES = { "/": "wallet/index.html", "/index.html": "wallet/index.html", "/app.js": "wallet/app.js", "/core.js": "wallet/core.js", "/ethers.umd.min.js": "node_modules/ethers/dist/ethers.umd.min.js" };
    const walletConfig = { name: "Test wallet", chainId: 31337, rpcUrl: "/rpc", historyBlocks: 100000, tokens: [{ address: token.target, symbol: "JPYC", name: "JPY Coin", version: "1", decimals: 18 }], splitters: [], escrows: [escrow.target] };
    const body = (req) => new Promise((ok) => { let s = ""; req.on("data", (c) => (s += c)); req.on("end", () => ok(s)); });
    servers.push(http.createServer(async (req, res) => {
      const url = new URL(req.url, "http://localhost");
      const send = (code, data, type) => { res.writeHead(code, { "content-type": type || "application/json", "access-control-allow-origin": "*" }); res.end(typeof data === "string" || Buffer.isBuffer(data) ? data : JSON.stringify(data)); };
      if (req.method === "OPTIONS") { res.writeHead(204, { "access-control-allow-origin": "*", "access-control-allow-headers": "content-type" }); return res.end(); }
      if (url.pathname === "/config.json") return send(200, walletConfig);
      if (req.method === "POST" && url.pathname === "/rpc") {
        const b = JSON.parse((await body(req)) || "{}");
        if (!READS.has(b.method)) return send(200, { jsonrpc: "2.0", id: b.id, error: { code: -32601, message: "read-only" } });
        const r = await fetch(RPC, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(b) });
        return send(200, await r.text());
      }
      const f = FILES[url.pathname];
      if (f) return send(200, fs.readFileSync(path.join(ROOT, f)), f.endsWith(".js") ? "text/javascript; charset=utf-8" : "text/html; charset=utf-8");
      send(404, { error: "not found" });
    }).listen(WALLET_PORT, "127.0.0.1"));

    // the site: a page with the marketplace panel, and its server handing the signed-in seller a session token
    servers.push(http.createServer(async (req, res) => {
      const url = new URL(req.url, SITE);
      if (url.pathname === "/token") {
        res.writeHead(200, { "content-type": "text/plain" });
        return res.end(await sessionFor("seller-1"));
      }
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(`<!doctype html><meta charset="utf-8"><title>site</title><script src="${base}/sdk/yenrail.js"></script>
<div id="deal"></div><script>
Yenrail.marketPanel("#deal", { endpoint: "${base}", token: () => fetch("/token").then((r) => r.text()), dealId: ${JSON.stringify(url.searchParams.get("deal") || "")} || undefined, pollMs: 1000, locale: "ja" });
</script>`);
    }).listen(SITE_PORT, "127.0.0.1"));

    // the buyer, from a script: a wallet that signs with a key
    const buyerProvider = {
      request: async (q) => {
        if (q.method === "eth_requestAccounts" || q.method === "eth_accounts") return [buyerKey.address];
        if (q.method === "personal_sign") return buyerKey.signMessage(ethers.getBytes(q.params[0]));
        if (q.method === "eth_signTypedData_v4") {
          const t = JSON.parse(q.params[1]);
          const types = Object.assign({}, t.types);
          delete types.EIP712Domain;
          return buyerKey.signTypedData(t.domain, types, t.message);
        }
        return provider.send(q.method, q.params || []);
      },
    };
    const buyer = Yenrail.market({ endpoint: base, token: () => sessionFor("buyer-1"), provider: buyerProvider, rpcUrl: RPC });
    await buyer.registerWallet({});
    await (await token.connect(owner).mint(buyerKey.address, E(20000))).wait();

    browser = await chromium.launch(process.env.CHROME ? { executablePath: process.env.CHROME } : {});
    const ctx = await browser.newContext({ locale: "ja-JP", viewport: { width: 520, height: 820 }, deviceScaleFactor: 1 });
    const errors = [];
    const watch = (page, name) => {
      page.on("console", (m) => m.type() === "error" && errors.push(name + ": " + m.text()));
      page.on("pageerror", (e) => errors.push(name + ": " + String(e)));
      page.on("response", (r) => r.status() >= 400 && errors.push(name + ": " + r.status() + " " + r.url()));
    };
    const site = await ctx.newPage();
    watch(site, "site");
    // the wallet's window: a new one, or the one still open (window.open with the same name reuses it)
    const watched = new Set();
    const popupAfter = async (click) => {
      await click();
      for (let i = 0; i < 120; i++) {
        const p = ctx.pages().find((x) => x.url().startsWith(WALLET) && !x.isClosed() && x !== site);
        if (p) {
          if (!watched.has(p)) {
            watched.add(p);
            watch(p, "wallet");
          }
          return p;
        }
        await sleep(250);
      }
      throw new Error("The wallet window did not open");
    };
    const approve = async (popup, shot) => {
      try {
        await popup.waitForSelector("button:has-text('承認')", { timeout: 30000 });
      } catch (e) {
        const t = await popup.textContent("body").catch(() => "(closed)");
        await site.screenshot({ path: path.join(OUT, "fail-site.png") }).catch(() => {});
        throw new Error("No approval screen. The wallet shows: " + String(t).replace(/\s+/g, " ").slice(0, 400) + " | site: " + (await site.textContent("body")).replace(/\s+/g, " ").slice(0, 300) + " | errors: " + errors.join(" / "));
      }
      if (shot) await popup.screenshot({ path: path.join(OUT, shot) });
      const text = (await popup.textContent("body")).replace(/\s+/g, " ").slice(0, 300);
      await popup.click("button:has-text('承認')");
      await popup.waitForEvent("close", { timeout: 10000 }).catch(() => {}); // it closes itself after signing
      return text;
    };

    // 1. the seller registers: the wallet is made in the popup, gives the receiving key, signs the registration
    await site.goto(SITE + "/");
    await site.waitForSelector("[data-action=register]");
    const popup = await popupAfter(() => site.click("[data-action=register]"));
    await popup.click("summary:has-text('パスキーが使えない時')");
    await popup.click("button:has-text('この端末だけの財布を作成')");
    const regText = await approve(popup, "1-register.png");
    log("registration shows:", regText);
    if (!/receiving key: xpub/.test(regText)) throw new Error("The registration message does not show the receiving key");
    await site.waitForSelector("[data-action=register]", { state: "detached", timeout: 20000 });

    // 2. two deals for the seller: each pays a new address
    const d1 = await api("POST", "/v1/deals", { orderId: "o-1", payerId: "buyer-1", payeeId: "seller-1", amount: "10000" });
    const d2 = await api("POST", "/v1/deals", { orderId: "o-2", payerId: "buyer-1", payeeId: "seller-1", amount: "3000" });
    const main = (await (await fetch(base + "/me", { headers: { authorization: "Bearer " + (await sessionFor("seller-1")) } })).json()).wallet;
    log("seller wallet", main, "deal addresses", d1.payee, d2.payee);
    if (d1.payee === main || d2.payee === main || d1.payee === d2.payee) throw new Error("The deal addresses are not new ones");

    // 3. the seller agrees in the popup, signed by the deal's address
    await site.goto(SITE + "/?deal=" + d1.id);
    await site.waitForSelector("[data-action=offer]");
    await site.screenshot({ path: path.join(OUT, "2-deal.png") });
    const offerText = await approve(await popupAfter(() => site.click("[data-action=offer]")), "3-offer.png");
    log("offer shows:", offerText);
    for (let i = 0; i < 40 && (await buyer.deal(d1.id)).status !== "offered"; i++) await sleep(250);

    // 4. the buyer pays; the seller delivers in the popup (the deal's address acts); the buyer confirms
    await buyer.pay(d1.id);
    for (let i = 0; i < 80 && (await buyer.deal(d1.id)).status !== "funded"; i++) await sleep(250);
    await site.waitForSelector("[data-action=deliver]", { timeout: 30000 });
    await approve(await popupAfter(() => site.click("[data-action=deliver]")), "4-deliver.png");
    for (let i = 0; i < 80 && (await buyer.deal(d1.id)).status !== "delivered"; i++) await sleep(250);
    if ((await buyer.deal(d1.id)).status !== "delivered") throw new Error("The delivery was not recorded");
    await buyer.act(d1.id, "release");
    for (let i = 0; i < 80 && (await buyer.deal(d1.id)).status !== "closed"; i++) await sleep(250);
    await site.screenshot({ path: path.join(OUT, "5-closed.png") });

    const atDeal = await token.balanceOf(d1.payee);
    const atMain = await token.balanceOf(main);
    const chainPayee = (await escrow.getDeal((await buyer.deal(d1.id)).chainDealId)).payee;
    log("paid to the deal address", ethers.formatUnits(atDeal, 18), "to the registered wallet", ethers.formatUnits(atMain, 18), "the chain names", chainPayee);
    if (atDeal !== E(9900) || atMain !== 0n || chainPayee !== d1.payee) throw new Error("The seller was not paid at the deal's own address");

    // 5. the wallet finds it among its receiving addresses
    const w = await ctx.newPage();
    watch(w, "wallet-home");
    await w.goto(WALLET + "?lang=ja");
    await w.getByRole("button", { name: "お店の受け取り" }).click();
    await w.locator("[data-shop-total]", { hasText: "9,900" }).waitFor({ timeout: 30000 });
    await w.screenshot({ path: path.join(OUT, "6-wallet.png"), fullPage: true });
    log("the wallet lists the deal address with 9,900 JPYC");

    const real = errors.filter((e) => !/favicon|ERR_CONNECTION_REFUSED|Failed to load resource/.test(e));
    if (real.length) throw new Error("Errors in the pages:\n" + real.join("\n"));
    log("ok");
  } finally {
    if (browser) await browser.close().catch(() => {});
    for (const s of servers) s.close();
    for (const p of procs) p.kill();
  }
}

main().then(() => process.exit(0), (e) => {
  console.error(e.stack || e.message);
  process.exit(1);
});
