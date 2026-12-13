// examples/laravel and examples/django on fresh apps in Docker, against the standalone checkout server and a local
// chain, with the same checks as scripts/e2e-rails.cjs:
//   1. buy, pay with the button, the page reloads as paid; the shop wallet got 1,200
//   2. an order whose page never reloads: the signed webhook alone marks it paid
//   3. a forged webhook is refused (400); a signed one for an unpaid order changes nothing
// django also runs examples/python against the server. Screenshots: reports/frameworks/<name>/.
//
//   PLAYWRIGHT=<path to playwright> CHROME=<path to chrome> node scripts/e2e-frameworks.cjs [laravel] [django] [--keep]
const fs = require("node:fs");
const path = require("node:path");
const { spawn, spawnSync } = require("node:child_process");
const { ethers } = require("ethers");
const { signWebhook } = require("../server/shop-api.cjs");

const ROOT = path.join(__dirname, "..");
const SRV_PORT = 18794;
const CHAIN_PORT = 8570;
const KEY = "e2e-frameworks-api-key-0123456789";
const SECRET = "e2e-frameworks-hook-secret-0123456789";
const FRAMEWORKS = {
  laravel: {
    image: "yenrail-laravel:13", port: 8091, prefix: "laravel-",
    start: "cp -r /overlay/. /app/ && rm -f /app/README.md && env | grep ^YENRAIL_ >> .env && php artisan migrate --force && PHP_CLI_SERVER_WORKERS=4 php artisan serve --no-reload --host=0.0.0.0 --port=8000",
    version: ["php", "artisan", "--version"],
    status: (id) => ["php", "artisan", "tinker", `--execute=echo App\\Models\\Order::find(${Number(id)})->status;`],
  },
  django: {
    image: "yenrail-django:5", port: 8092, prefix: "django-",
    start: [
      "cp -r /overlay/shop_pay /app/",
      `printf '\\nINSTALLED_APPS += ["shop_pay"]\\nALLOWED_HOSTS = ["localhost", "127.0.0.1"]\\n' >> mysite/settings.py`,
      `printf 'from django.urls import include, path\\nurlpatterns = [path("", include("shop_pay.urls"))]\\n' > mysite/urls.py`,
      "python manage.py makemigrations shop_pay && python manage.py migrate && python manage.py runserver 0.0.0.0:8000",
    ].join(" && "),
    version: ["python", "-c", "import django; print('Django', django.get_version())"],
    status: (id) => ["python", "manage.py", "shell", "-c", `from shop_pay.models import Order; print(Order.objects.get(id=${Number(id)}).status)`],
  },
};
const PICK = process.argv.slice(2).filter((a) => FRAMEWORKS[a]);
const NAMES = PICK.length ? PICK : Object.keys(FRAMEWORKS);
let OUT = path.join(ROOT, "reports", "frameworks");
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
  const containers = [];
  let browser;
  try {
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

    log("chain up");

    const { chromium } = require(process.env.PLAYWRIGHT || "playwright");
    browser = await chromium.launch(process.env.CHROME ? { executablePath: process.env.CHROME } : {});

    for (const name of NAMES) {
      const server = spawn(process.execPath, [path.join(ROOT, "bin/yenrail.cjs"), "serve"], {
        cwd: ROOT,
        env: Object.assign({}, process.env, {
          RPC_URL: `http://127.0.0.1:${CHAIN_PORT}`, CHAIN_ID: "31337", PORT: String(SRV_PORT), HOST: "0.0.0.0", STORE: "memory:", API_KEY: KEY,
          GAS_WALLET_KEY: HARDHAT_KEY0, PAYEE: shopWallet, TOKEN: token.target, TOKEN_NAME: "JPY Coin", TOKEN_VERSION: "1", DECIMALS: "18",
          PAY_ORIGINS: `http://localhost:${FRAMEWORKS[name].port}`, WEBHOOK_URL: `http://localhost:${FRAMEWORKS[name].port}/yenrail/webhook`, WEBHOOK_SECRET: SECRET, SHOP_NAME: "Framework test shop",
        }),
        stdio: ["ignore", fs.openSync(path.join(OUT, name + "-server.log"), "w"), fs.openSync(path.join(OUT, name + "-server.err"), "w")],
      });
      procs.push(server);
      await waitFor(async () => (await fetch(`http://127.0.0.1:${SRV_PORT}/healthz`)).ok, "the checkout server");
      const fw = FRAMEWORKS[name];
      // built before its first use: the Python check below runs in the Django image
      if (!docker(["images", "-q", fw.image])) docker(["build", "-t", fw.image, path.join(ROOT, "scripts", "docker", name)]);
      // the Python client alone, against the server
      if (name === "django") {
        const py = docker(["run", "--rm", "--add-host", "host.docker.internal:host-gateway",
          "-v", `${path.join(ROOT, "examples", "python").replace(/\\/g, "/")}:/x:ro`, "-w", "/x", FRAMEWORKS.django.image, "python", "-c", [
            "import hmac, hashlib, time, json",
            "from yenrail import Yenrail, YenrailError",
            `pay = Yenrail("http://host.docker.internal:${SRV_PORT}/pay", "${KEY}")`,
            'inv = pay.create_invoice({"amount": "300", "orderId": "py-1"}, idempotency_key="py-1")',
            'again = pay.create_invoice({"amount": "300", "orderId": "py-1"}, idempotency_key="py-1")',
            'assert inv["id"] == again["id"] and inv["status"] == "open", "idempotency"',
            'assert pay.payment(inv["id"])["orderId"] == "py-1", "read back"',
            'assert len(pay.payments(orderId="py-1")["data"]) == 1, "list"',
            "try:",
            `    Yenrail("http://host.docker.internal:${SRV_PORT}/pay", "wrong-key-0123456789").payments(); raise SystemExit("no 401")`,
            "except YenrailError as e:",
            '    assert e.status == 401, "code"',
            'body = \'{"a":1}\'; t = int(time.time()); sec = "s3cret-0123456789"',
            'good = "t=%d,v1=%s" % (t, hmac.new(sec.encode(), ("%d.%s" % (t, body)).encode(), hashlib.sha256).hexdigest())',
            'assert Yenrail.verify_webhook(body, good, sec) and Yenrail.verify_webhook(body.encode(), good, ["new-0123456789", sec]), "verify"',
            'assert not Yenrail.verify_webhook(body, good, "other-0123456789") and not Yenrail.verify_webhook(body + " ", good, sec), "forged"',
            'old = "t=%d,v1=%s" % (t - 1000, hmac.new(sec.encode(), ("%d.%s" % (t - 1000, body)).encode(), hashlib.sha256).hexdigest())',
            'assert not Yenrail.verify_webhook(body, old, sec), "stale"',
            `assert Yenrail.verify_webhook(${JSON.stringify(JSON.stringify({ type: "x" }))}, ${JSON.stringify(signWebhook(JSON.stringify({ type: "x" }), SECRET))}, "${SECRET}"), "server signature"`,
            "import sys; print('python client ok', sys.version.split()[0])",
          ].join("\n")]);
        log(py.split("\n").pop());
      }
      const NAME = "ep-fw-" + name;
      const SHOP = `http://localhost:${fw.port}`;
      const dir = path.join(OUT, name);
      fs.mkdirSync(dir, { recursive: true });
      docker(["rm", "-f", NAME], { ok: true });
      containers.push(NAME);
      docker(["run", "-d", "--name", NAME, "-p", `127.0.0.1:${fw.port}:8000`, "--add-host", "host.docker.internal:host-gateway",
        "-v", `${path.join(ROOT, "examples", name).replace(/\\/g, "/")}:/overlay:ro`,
        "-e", `YENRAIL_ENDPOINT=http://127.0.0.1:${SRV_PORT}/pay`, "-e", `YENRAIL_API_ENDPOINT=http://host.docker.internal:${SRV_PORT}/pay`,
        "-e", "YENRAIL_API_KEY=" + KEY, "-e", "YENRAIL_HOOK_SECRET=" + SECRET,
        fw.image, "sh", "-c", fw.start]);
      await waitFor(async () => (await fetch(SHOP + "/")).ok, name + " to answer", 120);
      log(name + ": " + docker(["exec", "-w", "/app", NAME, ...fw.version]).split("\n").pop() + " up");
      const status = (id) => docker(["exec", "-w", "/app", NAME, ...fw.status(id)]).trim().split("\n").pop().trim();
      await runChecks({ name, SHOP, dir, status, prefix: fw.prefix, browser, provider, buyer, token, shopWallet });
      if (process.platform === "win32") spawnSync("taskkill", ["/pid", String(server.pid), "/T", "/F"], { stdio: "ignore" });
      else server.kill();
      await waitFor(async () => { try { await fetch(`http://127.0.0.1:${SRV_PORT}/healthz`); return false; } catch (e) { return true; } }, "the checkout server to stop", 30, 500);
    }
    log("ok");
  } finally {
    if (browser) await browser.close();
    for (const p of procs) {
      if (process.platform === "win32") spawnSync("taskkill", ["/pid", String(p.pid), "/T", "/F"], { stdio: "ignore" });
      else p.kill();
    }
    if (!KEEP) for (const c of containers) docker(["rm", "-f", c], { ok: true });
  }
}

async function runChecks({ name, SHOP, dir, status, prefix, browser, provider, buyer, token, shopWallet }) {
    const ctx = await browser.newContext({ viewport: { width: 1000, height: 800 } });
    await ctx.exposeFunction("__rpc", async (method, params) => (method === "eth_requestAccounts" || method === "eth_accounts" ? [buyer] : provider.send(method, params || [])));
    await ctx.addInitScript(() => {
      window.ethereum = { request: ({ method, params }) => window.__rpc(method, params) };
    });
    const errors = [];
    const page = await ctx.newPage();
    page.on("pageerror", (e) => errors.push(String(e)));
    const shot = (file) => page.screenshot({ path: path.join(dir, file), fullPage: true });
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
    log(`${name} 1. order ${a}: paid 1200 JPYC, the page shows it paid`);

    // 2.
    const b = await buy();
    const url = page.url();
    await page.route(url, (r) => (r.request().isNavigationRequest() ? r.abort() : r.continue()));
    await page.getByRole("button", { name: /wallet/i }).click();
    await waitFor(() => status(b) === "paid", "the webhook to mark order " + b, 60, 1500);
    await page.unroute(url);
    log(`${name} 2. order ${b}: paid by the webhook alone`);

    // 3.
    const c = await buy();
    const inv = await page.locator("#pay").getAttribute("data-invoice");
    const body = JSON.stringify({ object: "event", id: "evt_" + "f".repeat(32), type: "payment.paid", data: { object: "payment", id: inv, status: "paid", amount: "1200", orderId: prefix + c } });
    const post = (sig) => fetch(`${SHOP}/yenrail/webhook`, { method: "POST", headers: { "content-type": "application/json", "yenrail-signature": sig }, body });
    const forged = await post(signWebhook(body, "not-the-secret-0123456789"));
    if (forged.status !== 400) throw new Error("A forged webhook answered " + forged.status);
    const signed = await post(signWebhook(body, SECRET));
    if (signed.status !== 200) throw new Error("A signed webhook answered " + signed.status);
    if (status(c) !== "pending") throw new Error("A webhook for an unpaid order moved order " + c);
    log(`${name} 3. order ${c}: a forged webhook is refused (400); a signed one for an unpaid order leaves it pending`);

    if (errors.length) throw new Error(name + " page errors: " + errors.join(" | "));
    await ctx.close();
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
