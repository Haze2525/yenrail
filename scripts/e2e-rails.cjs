// examples/rails on a fresh Rails 8 app in Docker, against the standalone checkout server and a local chain:
//   1. buy, pay with the button, the page reloads as paid; the shop wallet got 1,200
//   2. an order whose page never reloads: the signed webhook alone marks it paid
//   3. a forged webhook is refused (400); a signed one for an unpaid order changes nothing
// Also runs examples/ruby against the server (verify_webhook both ways). Screenshots: reports/rails/.
//
//   PLAYWRIGHT=<path to playwright> CHROME=<path to chrome> node scripts/e2e-rails.cjs [--keep]
const fs = require("node:fs");
const path = require("node:path");
const { spawn, spawnSync } = require("node:child_process");
const { ethers } = require("ethers");
const { signWebhook } = require("../server/shop-api.cjs");

const ROOT = path.join(__dirname, "..");
const OUT = path.join(ROOT, "reports", "rails");
const PORT = 8090;
const SRV_PORT = 18793;
const CHAIN_PORT = 8569;
const KEY = "e2e-rails-api-key-0123456789";
const SECRET = "e2e-rails-hook-secret-0123456789";
const SHOP = `http://localhost:${PORT}`;
const IMAGE = "yenrail-rails:8";
const NAME = "ep-rails";
const HARDHAT_KEY0 = "0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80"; // public test key of the local chain
const KEEP = process.argv.includes("--keep");
const sleep = (ms) => new Promise((ok) => setTimeout(ok, ms));
const log = (line) => {
  console.log(line);
  fs.appendFileSync(path.join(OUT, "log.txt"), new Date().toISOString() + " " + line + "\n");
};
function docker(args, opts = {}) {
  const r = spawnSync("docker", args, { encoding: "utf8", env: Object.assign({}, process.env, { MSYS_NO_PATHCONV: "1" }), maxBuffer: 1 << 26 });
  if (r.status !== 0 && !opts.ok) throw new Error(`docker ${args.slice(0, 4).join(" ")}: ${(r.stderr || "") + (r.stdout || "")}`.slice(-3000));
  return (r.stdout || "").trim();
}
const runner = (code) => docker(["exec", "-w", "/app", NAME, "bin/rails", "runner", code]).split("\n").pop();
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
      docker(["build", "-t", IMAGE, path.join(ROOT, "scripts", "docker", "rails")]);
    }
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

    procs.push(spawn(process.execPath, [path.join(ROOT, "bin/yenrail.cjs"), "serve"], {
      cwd: ROOT,
      env: Object.assign({}, process.env, {
        RPC_URL: `http://127.0.0.1:${CHAIN_PORT}`, CHAIN_ID: "31337", PORT: String(SRV_PORT), HOST: "0.0.0.0", STORE: "memory:", API_KEY: KEY,
        GAS_WALLET_KEY: HARDHAT_KEY0, PAYEE: shopWallet, TOKEN: token.target, TOKEN_NAME: "JPY Coin", TOKEN_VERSION: "1", DECIMALS: "18",
        PAY_ORIGINS: SHOP, WEBHOOK_URL: `${SHOP}/yenrail/webhook`, WEBHOOK_SECRET: SECRET, SHOP_NAME: "Rails test shop",
      }),
      stdio: ["ignore", fs.openSync(path.join(OUT, "server.log"), "w"), fs.openSync(path.join(OUT, "server.err"), "w")],
    }));
    await waitFor(async () => (await fetch(`http://127.0.0.1:${SRV_PORT}/healthz`)).ok, "the checkout server");
    log("chain and checkout server up");

    // the Ruby client alone, against the server
    const rb = docker(["run", "--rm", "--add-host", "host.docker.internal:host-gateway",
      "-v", `${path.join(ROOT, "examples", "ruby").replace(/\\/g, "/")}:/x:ro`, IMAGE, "ruby", "-e",
      `require "/x/yenrail"; pay = Yenrail.new("http://host.docker.internal:${SRV_PORT}/pay", "${KEY}")
       inv = pay.create_invoice({ amount: "300", orderId: "rb-1" }, idempotency_key: "rb-1")
       again = pay.create_invoice({ amount: "300", orderId: "rb-1" }, idempotency_key: "rb-1")
       raise "idempotency" unless inv["id"] == again["id"] && inv["status"] == "open"
       raise "read back" unless pay.payment(inv["id"])["orderId"] == "rb-1"
       raise "list" unless pay.payments(orderId: "rb-1")["data"].size == 1
       begin; Yenrail.new("http://host.docker.internal:${SRV_PORT}/pay", "wrong-key-0123456789").payments; raise "no 401"; rescue Yenrail::Error => e; raise "code" unless e.status == 401; end
       body = '{"a":1}'; t = Time.now.to_i
       good = "t=#{t},v1=" + OpenSSL::HMAC.hexdigest("SHA256", "s3cret-0123456789", "#{t}.#{body}")
       raise "verify" unless Yenrail.verify_webhook(body, good, "s3cret-0123456789") && Yenrail.verify_webhook(body, good, ["new-0123456789", "s3cret-0123456789"])
       raise "forged" if Yenrail.verify_webhook(body, good, "other-0123456789") || Yenrail.verify_webhook(body + " ", good, "s3cret-0123456789")
       old = "t=#{t - 1000},v1=" + OpenSSL::HMAC.hexdigest("SHA256", "s3cret-0123456789", "#{t - 1000}.#{body}")
       raise "stale" if Yenrail.verify_webhook(body, old, "s3cret-0123456789")
       puts "ruby client ok #{RUBY_VERSION}"`]);
    log(rb.split("\n").pop());
    // our webhook signature, checked by the Ruby verifier
    const sigBody = JSON.stringify({ type: "x" });
    const rbv = docker(["run", "--rm", "-v", `${path.join(ROOT, "examples", "ruby").replace(/\\/g, "/")}:/x:ro`, IMAGE, "ruby", "-e",
      `require "/x/yenrail"; puts Yenrail.verify_webhook(${JSON.stringify(sigBody)}, ${JSON.stringify(signWebhook(sigBody, SECRET))}, "${SECRET}")`]);
    if (rbv.split("\n").pop() !== "true") throw new Error("The Ruby verifier refused the server's signature");

    // the Rails app
    docker(["rm", "-f", NAME], { ok: true });
    docker(["run", "-d", "--name", NAME, "-p", `127.0.0.1:${PORT}:3000`, "--add-host", "host.docker.internal:host-gateway",
      "-v", `${path.join(ROOT, "examples", "rails").replace(/\\/g, "/")}:/overlay:ro`,
      "-e", `YENRAIL_ENDPOINT=http://127.0.0.1:${SRV_PORT}/pay`, "-e", `YENRAIL_API_ENDPOINT=http://host.docker.internal:${SRV_PORT}/pay`,
      "-e", "YENRAIL_API_KEY=" + KEY, "-e", "YENRAIL_HOOK_SECRET=" + SECRET,
      IMAGE, "sh", "-c", "cp -r /overlay/. /app/ && rm -f /app/README.md && bin/rails db:migrate && bin/rails server -b 0.0.0.0 -p 3000"]);
    await waitFor(async () => (await fetch(SHOP + "/")).ok, "the Rails app", 120);
    log("Rails " + runner("puts Rails.version") + " up");

    const { chromium } = require(process.env.PLAYWRIGHT || "playwright");
    browser = await chromium.launch(process.env.CHROME ? { executablePath: process.env.CHROME } : {});
    const ctx = await browser.newContext({ viewport: { width: 1000, height: 800 } });
    await ctx.exposeFunction("__rpc", async (method, params) => (method === "eth_requestAccounts" || method === "eth_accounts" ? [buyer] : provider.send(method, params || [])));
    await ctx.addInitScript(() => {
      window.ethereum = { request: ({ method, params }) => window.__rpc(method, params) };
    });
    const errors = [];
    const page = await ctx.newPage();
    page.on("pageerror", (e) => errors.push(String(e)));
    const shot = (name) => page.screenshot({ path: path.join(OUT, name), fullPage: true });
    const status = (id) => runner(`puts Order.find(${Number(id)}).status`);
    async function buy() {
      await page.goto(SHOP + "/");
      await page.getByRole("button", { name: "Buy" }).click();
      await page.waitForURL(/\/orders\//);
      await page.getByRole("button", { name: /wallet/i }).waitFor({ timeout: 30000 });
      return Number((await page.locator("h1").innerText()).replace(/\D/g, ""));
    }

    // 1.
    const a = await buy();
    await shot("1-pay.png");
    const before = await token.balanceOf(shopWallet);
    await page.getByRole("button", { name: /wallet/i }).click();
    await page.locator("#state", { hasText: "Paid" }).waitFor({ timeout: 90000 });
    await shot("2-paid.png");
    if (status(a) !== "paid") throw new Error("Order " + a + " is not paid");
    if ((await token.balanceOf(shopWallet)) - before !== ethers.parseUnits("1200", 18)) throw new Error("The shop wallet did not get 1200");
    log(`1. order ${a}: paid 1200 JPYC, the page shows it paid`);

    // 2.
    const b = await buy();
    const url = page.url();
    await page.route(url, (r) => (r.request().isNavigationRequest() ? r.abort() : r.continue()));
    await page.getByRole("button", { name: /wallet/i }).click();
    await waitFor(() => status(b) === "paid", "the webhook to mark order " + b, 60, 1500);
    await page.unroute(url);
    log(`2. order ${b}: paid by the webhook alone`);

    // 3.
    const c = await buy();
    const inv = await page.locator("#pay").getAttribute("data-invoice");
    const body = JSON.stringify({ object: "event", id: "evt_" + "f".repeat(32), type: "payment.paid", data: { object: "payment", id: inv, status: "paid", amount: "1200", orderId: "rails-" + c } });
    const post = (sig) => fetch(`${SHOP}/yenrail/webhook`, { method: "POST", headers: { "content-type": "application/json", "yenrail-signature": sig }, body });
    const forged = await post(signWebhook(body, "not-the-secret-0123456789"));
    if (forged.status !== 400) throw new Error("A forged webhook answered " + forged.status);
    const signed = await post(signWebhook(body, SECRET));
    if (signed.status !== 200) throw new Error("A signed webhook answered " + signed.status);
    if (status(c) !== "pending") throw new Error("A webhook for an unpaid order moved order " + c);
    log(`3. order ${c}: a forged webhook is refused (400); a signed one for an unpaid order leaves it pending`);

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
