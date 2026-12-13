// The EC-CUBE plugin (plugins/ec-cube/YenrailJpyc) on a real EC-CUBE 4.3 in Docker, against the standalone checkout
// server and a local chain:
//   1. a guest buys a sample product, chooses JPYC, places the order (決済処理中), pays on the plugin's page and lands on
//      ご注文完了; the order is 新規受付 with a payment date, and the shop wallet got the order's total
//   2. a second order whose buyer never comes back: the signed webhook alone moves it to 新規受付
//   3. a forged webhook (bad signature) is refused, and a correctly signed one for an unpaid order changes nothing
// Screenshots: reports/eccube/. Needs Docker; builds scripts/docker/eccube (EC-CUBE's release tarball, checked by SHA-256).
//
//   PLAYWRIGHT=<path to playwright> CHROME=<path to chrome> node scripts/e2e-eccube.cjs [--keep]
const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const { spawn, spawnSync } = require("node:child_process");
const { ethers } = require("ethers");
const { signWebhook } = require("../server/shop-api.cjs");

const ROOT = path.join(__dirname, "..");
const OUT = path.join(ROOT, "reports", "eccube");
const PORT = 8089;
const SRV_PORT = 18792;
const CHAIN_PORT = 8568;
const KEY = "e2e-eccube-api-key-0123456789";
const SECRET = "e2e-eccube-hook-secret-0123456789";
const SHOP = `http://localhost:${PORT}`;
const IMAGE = "yenrail-eccube:4.3.1-p1";
const NAME = "ep-eccube";
const PLUGIN = path.join(ROOT, "plugins", "ec-cube", "YenrailJpyc");
const HARDHAT_KEY0 = "0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80"; // public test key of the local chain
const KEEP = process.argv.includes("--keep");
const sleep = (ms) => new Promise((ok) => setTimeout(ok, ms));
const log = (line) => {
  console.log(line);
  fs.appendFileSync(path.join(OUT, "log.txt"), new Date().toISOString() + " " + line + "\n");
};

function docker(args, opts = {}) {
  const r = spawnSync("docker", args, { encoding: "utf8", env: Object.assign({}, process.env, { MSYS_NO_PATHCONV: "1" }), maxBuffer: 1 << 26, input: opts.input });
  if (r.status !== 0 && !opts.ok) throw new Error(`docker ${args.slice(0, 4).join(" ")}: ${(r.stderr || "") + (r.stdout || "")}`.slice(0, 4000));
  return ((r.stdout || "") + (opts.all ? r.stderr || "" : "")).trim();
}
const sh = (cmd, opts) => docker(["exec", "-u", "www-data", "-w", "/var/www/html", NAME, "sh", "-c", cmd], opts);
const console_ = (...args) => sh("php -d memory_limit=1024M -d error_reporting=24575 bin/console " + args.join(" ") + " 2>&1");
const sql = (q) => JSON.parse(sh(`php -r '$d=new PDO("sqlite:/var/www/html/var/eccube.db");echo json_encode($d->query(base64_decode("${Buffer.from(q).toString("base64")}"))->fetchAll(PDO::FETCH_ASSOC));'`));

async function waitFor(fn, what, tries = 120, ms = 1000) {
  for (let i = 0; i < tries; i++) {
    try {
      if (await fn()) return;
    } catch (e) {
      /* not yet */
    }
    await sleep(ms);
  }
  throw new Error("Timed out waiting for " + what);
}

async function main() {
  fs.mkdirSync(OUT, { recursive: true });
  fs.writeFileSync(path.join(OUT, "log.txt"), "");
  const procs = [];
  let browser;
  try {
    if (!docker(["images", "-q", IMAGE])) {
      log("building " + IMAGE);
      docker(["build", "-t", IMAGE, path.join(ROOT, "scripts", "docker", "eccube")]);
    }

    // the chain and a mock JPYC (EIP-3009) held by the buyer
    procs.push(spawn(process.execPath, [path.join(ROOT, "node_modules/hardhat/internal/cli/cli.js"), "node", "--port", String(CHAIN_PORT)], { cwd: ROOT, stdio: "ignore" }));
    const provider = new ethers.JsonRpcProvider(`http://127.0.0.1:${CHAIN_PORT}`, undefined, { cacheTimeout: -1 });
    await waitFor(() => provider.send("eth_chainId", []), "the local chain", 120, 500);
    const accounts = await provider.send("eth_accounts", []);
    const buyer = accounts[3];
    const shopWallet = accounts[1];
    const art = JSON.parse(fs.readFileSync(path.join(ROOT, "artifacts/contracts/test/MockToken.sol/MockToken.json"), "utf8"));
    const token = await new ethers.ContractFactory(art.abi, art.bytecode, await provider.getSigner(0)).deploy();
    await token.waitForDeployment();
    await (await token.mint(buyer, ethers.parseUnits("1000000", 18))).wait();
    log("chain up, token " + token.target);

    procs.push(spawn(process.execPath, [path.join(ROOT, "bin/yenrail.cjs"), "serve"], {
      cwd: ROOT,
      env: Object.assign({}, process.env, {
        RPC_URL: `http://127.0.0.1:${CHAIN_PORT}`, CHAIN_ID: "31337", PORT: String(SRV_PORT), HOST: "0.0.0.0", STORE: "memory:", API_KEY: KEY,
        GAS_WALLET_KEY: HARDHAT_KEY0, PAYEE: shopWallet, TOKEN: token.target, TOKEN_NAME: "JPY Coin", TOKEN_VERSION: "1", DECIMALS: "18",
        PAY_ORIGINS: SHOP, WEBHOOK_URL: `${SHOP}/yenrail_jpyc/webhook`, WEBHOOK_SECRET: SECRET, SHOP_NAME: "EC-CUBE test shop",
      }),
      stdio: ["ignore", fs.openSync(path.join(OUT, "server.log"), "w"), fs.openSync(path.join(OUT, "server.err"), "w")],
    }));
    await waitFor(async () => (await fetch(`http://127.0.0.1:${SRV_PORT}/healthz`)).ok, "the checkout server");
    log("checkout server up");

    // EC-CUBE with the plugin
    docker(["rm", "-f", NAME], { ok: true });
    docker(["run", "-d", "--name", NAME, "-p", `127.0.0.1:${PORT}:80`, "--add-host", "host.docker.internal:host-gateway",
      "-v", `${PLUGIN.replace(/\\/g, "/")}:/var/www/html/app/Plugin/YenrailJpyc:ro`, IMAGE]);
    const env = [
      "APP_ENV=prod", "APP_DEBUG=0", "DATABASE_URL=sqlite:////var/www/html/var/eccube.db", "DATABASE_SERVER_VERSION=3", "DATABASE_CHARSET=utf8",
      "MAILER_DSN=null://null", "ECCUBE_AUTH_MAGIC=" + crypto.randomBytes(16).toString("hex"), "ECCUBE_ADMIN_ROUTE=admin", "ECCUBE_TEMPLATE_CODE=default",
      "ECCUBE_LOCALE=ja", "TRUSTED_HOSTS=^127\\.0\\.0\\.1$,^localhost$",
      `YENRAIL_ENDPOINT=http://127.0.0.1:${SRV_PORT}/pay`, `YENRAIL_API_ENDPOINT=http://host.docker.internal:${SRV_PORT}/pay`,
      "YENRAIL_API_KEY=" + KEY, "YENRAIL_HOOK_SECRET=" + SECRET, "",
    ].join("\n");
    docker(["exec", "-i", "-u", "www-data", NAME, "sh", "-c", "cat > /var/www/html/.env"], { input: env });
    log("install: " + console_("eccube:install", "-n").split("\n").slice(-3).join(" | "));
    log("plugin install: " + console_("eccube:plugin:install", "--code=YenrailJpyc").split("\n").slice(-2).join(" | "));
    log("plugin enable: " + console_("eccube:plugin:enable", "--code=YenrailJpyc").split("\n").slice(-2).join(" | "));
    console_("cache:clear", "--no-warmup");
    const payment = sql("SELECT id, visible FROM dtb_payment WHERE payment_method = 'JPYC'");
    if (!payment.length || Number(payment[0].visible) !== 1) throw new Error("No visible JPYC payment method: " + JSON.stringify(payment));
    await waitFor(async () => (await fetch(SHOP + "/")).ok, "EC-CUBE's top page", 60);
    log("EC-CUBE up, payment method " + payment[0].id);

    // the buyer, with a wallet app that is the local chain's account 3
    const { chromium } = require(process.env.PLAYWRIGHT || "playwright");
    browser = await chromium.launch(process.env.CHROME ? { executablePath: process.env.CHROME } : {});
    const ctx = await browser.newContext({ locale: "ja-JP", viewport: { width: 1200, height: 1000 } });
    await ctx.exposeFunction("__rpc", async (method, params) => (method === "eth_requestAccounts" || method === "eth_accounts" ? [buyer] : provider.send(method, params || [])));
    await ctx.addInitScript(() => {
      window.ethereum = { request: ({ method, params }) => window.__rpc(method, params) };
    });
    const errors = [];
    const page = await ctx.newPage();
    page.on("pageerror", (e) => errors.push(String(e)));
    const shot = (name) => page.screenshot({ path: path.join(OUT, name), fullPage: true });

    async function placeOrder(n) {
      await page.goto(SHOP + "/products/detail/2");
      await page.locator("button.add-cart").click();
      await page.getByRole("link", { name: "カートへ進む" }).click();
      await page.getByRole("link", { name: "レジに進む" }).click();
      await page.getByRole("link", { name: "ゲスト購入" }).click();
      const f = (name, v) => page.locator(`[name="nonmember${name}"]`).fill(v);
      await f("[name][name01]", "山田");
      await f("[name][name02]", "太郎");
      await f("[kana][kana01]", "ヤマダ");
      await f("[kana][kana02]", "タロウ");
      await f("[postal_code]", "1000001");
      await page.locator('[name="nonmember[address][pref]"]').selectOption({ label: "東京都" });
      await f("[address][addr01]", "千代田区千代田");
      await f("[address][addr02]", "1-1");
      await f("[phone_number]", "0300000000");
      await f("[email][first]", `buyer${n}@example.com`);
      await f("[email][second]", `buyer${n}@example.com`);
      await page.getByRole("button", { name: "次へ" }).click();
      await page.getByText("JPYC", { exact: true }).click();
      await page.waitForLoadState("load");
      if (n === 1) await shot("1-shopping.png");
      await page.getByRole("button", { name: "確認する" }).click();
      await page.getByRole("button", { name: "注文する" }).click();
      await page.waitForURL(/yenrail_jpyc\/pay/, { timeout: 60000 });
      await page.getByRole("button", { name: "ウォレットで支払い" }).waitFor({ timeout: 30000 });
      const order = sql("SELECT id, payment_total, order_status_id FROM dtb_order WHERE order_status_id = 7 ORDER BY id DESC LIMIT 1")[0];
      return order;
    }
    const orderRow = (id) => sql(`SELECT order_status_id, payment_date, note FROM dtb_order WHERE id = ${Number(id)}`)[0];

    // 1. pay and come back
    const first = await placeOrder(1);
    await shot("2-pay.png");
    const total = ethers.parseUnits(String(Math.round(Number(first.payment_total))), 18);
    const before = await token.balanceOf(shopWallet);
    await page.getByRole("button", { name: "ウォレットで支払い" }).click();
    await page.waitForURL(/shopping\/complete/, { timeout: 90000 });
    await shot("3-complete.png");
    const r1 = orderRow(first.id);
    if (Number(r1.order_status_id) !== 1 || !r1.payment_date) throw new Error("Order " + first.id + ": " + JSON.stringify(r1));
    if ((await token.balanceOf(shopWallet)) - before !== total) throw new Error("The shop wallet did not get " + ethers.formatUnits(total, 18));
    log(`1. order ${first.id}: paid ${ethers.formatUnits(total, 18)} JPYC, 新規受付 with a payment date`);

    // 2. the buyer never comes back: only the webhook can move it
    const second = await placeOrder(2);
    await page.route(/yenrail_jpyc\/return/, (r) => r.abort());
    await page.getByRole("button", { name: "ウォレットで支払い" }).click();
    await waitFor(() => Number(orderRow(second.id).order_status_id) === 1, "the webhook to settle order " + second.id, 60, 1000);
    await page.unroute(/yenrail_jpyc\/return/);
    // the buyer's page still reaches ご注文完了 by itself (the waiting page reloads), before the next order starts
    await page.waitForURL(/shopping\/complete/, { timeout: 30000 }).catch(() => {});
    await page.waitForLoadState("load");
    if (!/JPYC inv_/.test(orderRow(second.id).note || "")) throw new Error("No payment note on order " + second.id);
    log(`2. order ${second.id}: 新規受付 by the webhook alone`);

    // 3. forged webhooks
    const third = await placeOrder(3);
    const inv = (await page.locator("#yenrail-jpyc").getAttribute("data-invoice")) || "";
    const body = JSON.stringify({ object: "event", id: "evt_" + "e".repeat(32), type: "payment.paid", data: { object: "payment", id: inv, status: "paid", amount: String(Math.round(Number(third.payment_total))), orderId: "eccube-" + third.id } });
    const post = (sig) => fetch(`${SHOP}/yenrail_jpyc/webhook`, { method: "POST", headers: { "content-type": "application/json", "yenrail-signature": sig }, body });
    const forged = await post(signWebhook(body, "not-the-secret-0123456789"));
    if (forged.status !== 400) throw new Error("A forged webhook answered " + forged.status);
    const signed = await post(signWebhook(body, SECRET));
    if (signed.status !== 200) throw new Error("A signed webhook answered " + signed.status + " " + (await signed.text()).slice(0, 300));
    if (Number(orderRow(third.id).order_status_id) !== 7) throw new Error("A webhook for an unpaid order moved order " + third.id);
    log(`3. order ${third.id}: a forged webhook is refused (400); a signed one for an unpaid order leaves it 決済処理中`);

    if (errors.length) throw new Error("Page errors: " + errors.join(" | "));
    log("ok");
  } finally {
    if (browser) await browser.close();
    for (const p of procs) {
      if (process.platform === "win32") spawnSync("taskkill", ["/pid", String(p.pid), "/T", "/F"], { stdio: "ignore" });
      else p.kill();
    }
    if (!KEEP) docker(["rm", "-f", NAME], { ok: true });
  }
}

main().catch((e) => {
  console.error(e);
  try {
    log("FAILED: " + (e && e.message));
  } catch (x) {
    /* no folder */
  }
  process.exit(1);
});
