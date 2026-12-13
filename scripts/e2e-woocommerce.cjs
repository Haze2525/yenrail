// The WooCommerce plugin (plugins/woocommerce/yenrail-jpyc) on a real WordPress + WooCommerce in Docker, against
// the standalone checkout server and a local chain:
//   1. block checkout: the JPYC method is offered, the order is placed, the pay button appears on the order's pay page,
//      the buyer pays, and the order is "processing" (marked by the buyer's return, read back from the server)
//   2. a second order whose buyer never comes back: the signed webhook alone marks it paid
//   3. a forged webhook (bad signature) is refused, and a correctly signed one for an unpaid order changes nothing
// Screenshots: reports/woocommerce/. Needs Docker and the images wordpress:6-php8.3-apache, wordpress:cli-php8.3, mariadb:11.
//
//   PLAYWRIGHT=<path to playwright> CHROME=<path to chrome> node scripts/e2e-woocommerce.cjs [--keep]
const fs = require("node:fs");
const path = require("node:path");
const { spawn, spawnSync } = require("node:child_process");
const { ethers } = require("ethers");
const { signWebhook } = require("../server/shop-api.cjs");

const ROOT = path.join(__dirname, "..");
const OUT = path.join(ROOT, "reports", "woocommerce");
const WP_PORT = 8088;
const SRV_PORT = 18791;
const CHAIN_PORT = 8567;
const KEY = "e2e-woo-api-key-0123456789";
const SECRET = "e2e-woo-hook-secret-0123456789";
const SHOP = `http://localhost:${WP_PORT}`;
const PLUGIN = path.join(ROOT, "plugins", "woocommerce", "yenrail-jpyc");
const HARDHAT_KEY0 = "0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80"; // public test key of the local chain
const KEEP = process.argv.includes("--keep");
const sleep = (ms) => new Promise((ok) => setTimeout(ok, ms));
const log = (line) => {
  console.log(line);
  fs.appendFileSync(path.join(OUT, "log.txt"), new Date().toISOString() + " " + line + "\n");
};
const winPath = (p) => p.replace(/\\/g, "/");

function docker(args, opts = {}) {
  const r = spawnSync("docker", args, { encoding: "utf8", env: Object.assign({}, process.env, { MSYS_NO_PATHCONV: "1" }), maxBuffer: 1 << 24 });
  if (r.status !== 0 && !opts.ok) throw new Error(`docker ${args.slice(0, 3).join(" ")}: ${r.stderr || r.stdout}`);
  if (opts.all) return ((r.stdout || "") + (r.stderr || "")).trim();
  return (r.stdout || "").trim();
}
const DB_ENV = ["-e", "WORDPRESS_DB_HOST=ep-wp-db", "-e", "WORDPRESS_DB_USER=wp", "-e", "WORDPRESS_DB_PASSWORD=wp", "-e", "WORDPRESS_DB_NAME=wp"];
const wpAll = (...args) => docker(["run", "--rm", "--network", "ep-wp", "--volumes-from", "ep-wp-web", "--user", "33:33", ...DB_ENV, "wordpress:cli-php8.3", "php", "-d", "memory_limit=1024M", "/usr/local/bin/wp", ...args], { all: true });
const wp = (...args) => docker(["run", "--rm", "--network", "ep-wp", "--volumes-from", "ep-wp-web", "--user", "33:33", ...DB_ENV, "wordpress:cli-php8.3", "php", "-d", "memory_limit=1024M", "/usr/local/bin/wp", ...args]);
const stopDocker = () => {
  docker(["rm", "-f", "ep-wp-web", "ep-wp-db"], { ok: true });
  docker(["network", "rm", "ep-wp"], { ok: true });
};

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
    // the chain and a mock JPYC (EIP-3009) held by the buyer
    procs.push(spawn(process.execPath, [path.join(ROOT, "node_modules/hardhat/internal/cli/cli.js"), "node", "--port", String(CHAIN_PORT)], { cwd: ROOT, stdio: "ignore" }));
    const provider = new ethers.JsonRpcProvider(`http://127.0.0.1:${CHAIN_PORT}`, undefined, { cacheTimeout: -1 });
    await waitFor(() => provider.send("eth_chainId", []), "the local chain", 120, 500);
    const accounts = await provider.send("eth_accounts", []);
    const buyer = accounts[3];
    const shopWallet = accounts[1];
    const art = JSON.parse(fs.readFileSync(path.join(ROOT, "artifacts/contracts/test/MockToken.sol/MockToken.json"), "utf8"));
    const deployer = await provider.getSigner(0);
    const token = await new ethers.ContractFactory(art.abi, art.bytecode, deployer).deploy();
    await token.waitForDeployment();
    await (await token.mint(buyer, ethers.parseUnits("100000", 18))).wait();
    log("chain up, token " + token.target);

    // the checkout server, reachable from the browser (127.0.0.1) and from the WordPress container (host.docker.internal)
    const srvEnv = Object.assign({}, process.env, {
      RPC_URL: `http://127.0.0.1:${CHAIN_PORT}`, CHAIN_ID: "31337", PORT: String(SRV_PORT), HOST: "0.0.0.0", STORE: "memory:", API_KEY: KEY,
      GAS_WALLET_KEY: HARDHAT_KEY0, PAYEE: shopWallet, TOKEN: token.target, TOKEN_NAME: "JPY Coin", TOKEN_VERSION: "1", DECIMALS: "18",
      PAY_ORIGINS: SHOP, WEBHOOK_URL: `${SHOP}/?wc-api=yenrail_jpyc`, WEBHOOK_SECRET: SECRET, SHOP_NAME: "Woo test shop",
    });
    procs.push(spawn(process.execPath, [path.join(ROOT, "bin/yenrail.cjs"), "serve"], { cwd: ROOT, env: srvEnv, stdio: ["ignore", fs.openSync(path.join(OUT, "server.log"), "w"), fs.openSync(path.join(OUT, "server.err"), "w")] }));
    await waitFor(async () => (await fetch(`http://127.0.0.1:${SRV_PORT}/healthz`)).ok, "the checkout server");
    log("checkout server up");

    // WordPress + WooCommerce
    stopDocker();
    docker(["network", "create", "ep-wp"]);
    docker(["run", "-d", "--name", "ep-wp-db", "--network", "ep-wp", "-e", "MARIADB_ROOT_PASSWORD=root", "-e", "MARIADB_DATABASE=wp", "-e", "MARIADB_USER=wp", "-e", "MARIADB_PASSWORD=wp", "mariadb:11"]);
    docker(["run", "-d", "--name", "ep-wp-web", "--network", "ep-wp", "-p", `127.0.0.1:${WP_PORT}:80`, "--add-host", "host.docker.internal:host-gateway", ...DB_ENV,
      "-v", `${winPath(PLUGIN)}:/var/www/html/wp-content/plugins/yenrail-jpyc:ro`, "wordpress:6-php8.3-apache"]);
    await waitFor(async () => [200, 302, 500].includes((await fetch(SHOP + "/wp-login.php", { redirect: "manual" })).status) && fs.existsSync, "WordPress files", 120);
    await waitFor(() => wp("db", "check") !== null, "the database", 60, 2000);
    wp("core", "install", `--url=${SHOP}`, "--title=Woo test shop", "--admin_user=admin", "--admin_password=admin-pass-0123", "--admin_email=admin@example.com", "--skip-email");
    wp("core", "update"); // the image may trail the release WooCommerce needs
    wp("core", "update-db");
    wp("plugin", "install", "woocommerce", "--activate");
    // WooCommerce finishes installing on the next load, which can end that command early: warm up, then activate until it holds
    wpAll("option", "get", "siteurl");
    for (let i = 0; i < 5 && !wpAll("plugin", "list", "--status=active", "--field=name").includes("yenrail-jpyc"); i++) log("activate: " + wpAll("plugin", "activate", "yenrail-jpyc"));
    for (const [k, v] of [["woocommerce_currency", "JPY"], ["woocommerce_price_num_decimals", "0"], ["woocommerce_default_country", "JP:JP13"], ["woocommerce_coming_soon", "no"],
      ["woocommerce_store_address", "1-1 Chiyoda"], ["woocommerce_store_city", "Chiyoda-ku"], ["woocommerce_store_postcode", "100-0001"], ["woocommerce_onboarding_profile", '{"skipped":true}']]) wp("option", "update", k, v);
    wp("wc", "tool", "run", "install_pages", "--user=admin");
    wp("rewrite", "structure", "/%postname%/", "--hard"); // pretty links, as most shops use
    const productId = wp("wc", "product", "create", "--name=Voice pack", "--regular_price=1200", "--virtual=true", "--user=admin", "--porcelain");
    wp("option", "update", "woocommerce_yenrail_jpyc_settings", JSON.stringify({
      enabled: "yes", title: "JPYC", description: "Pay with JPYC from your wallet.", endpoint: `http://127.0.0.1:${SRV_PORT}/pay`,
      api_endpoint: `http://host.docker.internal:${SRV_PORT}/pay`, api_key: KEY, hook_secret: SECRET, wallet_url: "",
    }), "--format=json");
    log("active plugins: " + wp("plugin", "list", "--status=active", "--field=name").split(/\s+/).join(", "));
    wp("plugin", "is-active", "yenrail-jpyc");
    log(`WordPress ${wp("core", "version")}, WooCommerce ${wp("plugin", "get", "woocommerce", "--field=version")}, product ${productId}`);

    // the buyer, with a wallet app that is the local chain's account 3
    const { chromium } = require(process.env.PLAYWRIGHT || "playwright");
    browser = await chromium.launch(process.env.CHROME ? { executablePath: process.env.CHROME } : {});
    const ctx = await browser.newContext({ viewport: { width: 1200, height: 1000 }, deviceScaleFactor: 1 });
    await ctx.exposeFunction("__rpc", async (method, params) => (method === "eth_requestAccounts" || method === "eth_accounts" ? [buyer] : provider.send(method, params || [])));
    await ctx.addInitScript(() => {
      window.ethereum = { request: ({ method, params }) => window.__rpc(method, params) };
    });
    const errors = [];
    const page = await ctx.newPage();
    page.on("pageerror", (e) => errors.push(String(e)));

    async function placeOrder(n) {
      await page.goto(`${SHOP}/?add-to-cart=${productId}`);
      await page.goto(`${SHOP}/checkout/`);
      await page.locator("#email").fill(`buyer${n}@example.com`);
      const field = async (id, v) => {
        const l = page.locator(`#billing-${id}, #shipping-${id}`).first();
        if ((await l.count()) && (await l.isVisible())) await l.fill(v); // a returning buyer's address is kept and folded
      };
      await field("first_name", "Taro");
      await field("last_name", "Yamada");
      await field("address_1", "1-1 Chiyoda");
      await field("city", "Chiyoda-ku");
      await field("postcode", "100-0001");
      await field("phone", "0300000000");
      const state = page.locator("#billing-state, #shipping-state").first();
      if ((await state.count()) && (await state.isVisible())) {
        if ((await state.evaluate((e) => e.tagName)) === "SELECT") await state.selectOption("JP13");
        else await state.fill("Tokyo");
      }
      const method = page.getByLabel("JPYC", { exact: true });
      if (await method.count()) await method.check();
      if (n === 1) await page.screenshot({ path: path.join(OUT, "1-checkout.png"), fullPage: true });
      await page.getByRole("button", { name: /Place Order/i }).click();
      await page.waitForURL(/order-pay/, { timeout: 60000 });
      const orderId = Number(page.url().match(/order-pay\/(\d+)/)[1]);
      await page.getByRole("button", { name: "Pay with wallet" }).waitFor({ timeout: 30000 });
      return orderId;
    }
    const status = (id) => wp("wc", "shop_order", "get", String(id), "--field=status", "--user=admin");

    // 1. pay and come back
    const first = await placeOrder(1);
    await page.screenshot({ path: path.join(OUT, "2-order-pay.png"), fullPage: true });
    const before = await token.balanceOf(shopWallet);
    await page.getByRole("button", { name: "Pay with wallet" }).click();
    await page.waitForURL(/order-received/, { timeout: 90000 });
    await page.screenshot({ path: path.join(OUT, "3-order-received.png"), fullPage: true });
    if (status(first) !== "processing") throw new Error("Order " + first + " is " + status(first));
    const got = (await token.balanceOf(shopWallet)) - before;
    if (got !== ethers.parseUnits("1200", 18)) throw new Error("The shop wallet got " + ethers.formatUnits(got, 18));
    log(`1. order ${first}: paid 1,200 JPYC to the shop wallet, status processing`);

    // 2. the buyer never comes back: only the webhook can mark it paid
    const second = await placeOrder(2);
    await page.route(/order-received/, (r) => r.abort());
    await page.getByRole("button", { name: "Pay with wallet" }).click();
    await waitFor(() => status(second) === "processing", "the webhook to mark order " + second + " paid", 60, 1000);
    await page.unroute(/order-received/);
    const notes = wp("eval", `foreach (wc_get_order_notes(["order_id" => ${second}]) as $n) echo $n->content, "\n";`);
    if (!/JPYC payment inv_\w+ received: 1200 JPYC/.test(notes)) throw new Error("No payment note on order " + second + ": " + notes);
    log(`2. order ${second}: marked paid by the webhook alone`);

    // 3. forged webhooks
    const third = await placeOrder(3);
    const inv = (await page.locator("#yenrail-jpyc").getAttribute("data-invoice")) || "";
    const body = JSON.stringify({ object: "event", id: "evt_" + "f".repeat(32), type: "payment.paid", data: { object: "payment", id: inv, status: "paid", amount: "1200", orderId: "wc-" + third } });
    const post = (sig) => fetch(`${SHOP}/?wc-api=yenrail_jpyc`, { method: "POST", headers: { "content-type": "application/json", "yenrail-signature": sig }, body });
    const forged = await post(signWebhook(body, "not-the-secret-0123456789"));
    if (forged.status !== 400) throw new Error("A forged webhook answered " + forged.status);
    const signed = await post(signWebhook(body, SECRET));
    if (signed.status !== 200) throw new Error("A signed webhook answered " + signed.status);
    if (status(third) !== "pending") throw new Error("A webhook for an unpaid invoice changed order " + third + " to " + status(third));
    log(`3. order ${third}: a forged webhook is refused (400); a signed one for an unpaid invoice leaves it pending`);

    if (errors.length) throw new Error("Page errors: " + errors.join(" | "));
    log("ok");
  } finally {
    if (browser) await browser.close();
    for (const p of procs) {
      if (process.platform === "win32") spawnSync("taskkill", ["/pid", String(p.pid), "/T", "/F"], { stdio: "ignore" });
      else p.kill();
    }
    if (!KEEP) stopDocker();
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
