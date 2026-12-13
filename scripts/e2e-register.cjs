// The register in a real browser: on the local shop demo, the shop types 1,500 on /pay/register and a QR code of a
// payment link appears; a customer's phone opens that link in the passkey wallet and pays; the register turns to
// "paid". Screenshots: reports/register/.
//
//   PLAYWRIGHT=<path to playwright> CHROME=<path to chrome> node scripts/e2e-register.cjs
const fs = require("node:fs");
const path = require("node:path");
const { spawn, spawnSync } = require("node:child_process");
const { ethers } = require("ethers");

const ROOT = path.join(__dirname, "..");
const PORT = Number(process.env.PORT || 4204);
const CHAIN_PORT = Number(process.env.CHAIN_PORT || 8566);
const OUT = path.join(ROOT, "reports", "register");
const KEY = "e2e-register-key-0123456789";
const sleep = (ms) => new Promise((ok) => setTimeout(ok, ms));
const E = (n) => ethers.parseUnits(String(n), 18);

async function main() {
  const { chromium } = require(process.env.PLAYWRIGHT || "playwright");
  fs.mkdirSync(OUT, { recursive: true });
  const env = Object.assign({}, process.env, { PORT: String(PORT), WALLET_PORT: String(PORT + 1), CONSOLE_PORT: String(PORT + 2), CHAIN_PORT: String(CHAIN_PORT), API_KEY: KEY, DEMO_HISTORY: "1" });
  const demo = spawn(process.execPath, [path.join(ROOT, "scripts", "shop-demo.cjs")], { cwd: ROOT, env, stdio: "ignore" });
  const base = `http://127.0.0.1:${PORT}`;
  const walletUrl = `http://localhost:${PORT + 1}/`;
  const api = async (p, opts = {}) => {
    const r = await fetch(base + "/pay/v1" + p, { method: opts.method || "GET", headers: { authorization: "Bearer " + KEY, "content-type": "application/json" }, body: opts.body ? JSON.stringify(opts.body) : undefined });
    if (!r.ok) throw new Error(p + ": " + r.status + " " + (await r.text()));
    return r.json();
  };
  let browser;
  try {
    for (let i = 0; ; i++) {
      if (await api("/shop").then(() => true, () => false)) break;
      if (i > 480) throw new Error("The shop demo did not start");
      await sleep(500);
    }
    const provider = new ethers.JsonRpcProvider(`http://127.0.0.1:${CHAIN_PORT}`, undefined, { cacheTimeout: -1 });
    const shopInfo = await api("/shop");
    const token = new ethers.Contract(shopInfo.token, ["function mint(address,uint256)", "function balanceOf(address) view returns (uint256)"], await provider.getSigner(9));

    browser = await chromium.launch(process.env.CHROME ? { executablePath: process.env.CHROME } : {});
    const errors = [];
    const ctx = await browser.newContext({ locale: "ja-JP", viewport: { width: 600, height: 900 }, deviceScaleFactor: 2 });
    const watch = (page, name) => {
      page.on("console", (m) => m.type() === "error" && errors.push(name + ": " + m.text()));
      page.on("pageerror", (e) => errors.push(name + ": " + String(e)));
    };
    // the shop's register
    const reg = await ctx.newPage();
    watch(reg, "register");
    await reg.goto(`${base}/pay/register#key=${KEY}`);
    for (const d of ["1", "5", "0", "0"]) await reg.click(`[data-key="${d}"]`);
    await reg.locator("[data-amount]", { hasText: "1,500" }).waitFor();
    await reg.screenshot({ path: path.join(OUT, "1-amount-ja.png") });
    await reg.click("[data-action=show]");
    const url = await (await reg.waitForSelector("img[data-qr]", { timeout: 30000 })).getAttribute("data-url");
    if (!url.startsWith(walletUrl) || !url.includes("amount=1500")) throw new Error("The QR code holds " + url);
    await reg.screenshot({ path: path.join(OUT, "2-qr-ja.png") });

    // the customer's phone: a wallet with JPYC opens the link and pays
    const phone = await browser.newContext({ locale: "ja-JP", viewport: { width: 390, height: 844 }, deviceScaleFactor: 2 });
    const cust = await phone.newPage();
    watch(cust, "customer");
    await cust.goto(walletUrl + "?lang=ja");
    await cust.locator("summary", { hasText: "パスキーが使えない時" }).click();
    await cust.getByRole("button", { name: "この端末だけの財布を作成" }).click();
    const me = await cust.evaluate(() => JSON.parse(localStorage.getItem("ewallet.v1")).address);
    await (await token.mint(me, E(3000))).wait();
    await cust.goto("about:blank");
    await cust.goto(url);
    await cust.click("button.primary:has-text('支払い')");
    await cust.waitForSelector("text=支払いました", { timeout: 30000 });
    await cust.screenshot({ path: path.join(OUT, "3-customer-paid-ja.png") });

    // the register sees it
    await reg.locator("[data-paid]", { hasText: "1,500" }).waitFor({ timeout: 60000 });
    await reg.screenshot({ path: path.join(OUT, "4-paid-ja.png") });
    const left = await token.balanceOf(me);
    if (left !== E(1500)) throw new Error("The customer should have 1,500 left, not " + ethers.formatUnits(left, 18));
    if (errors.length) throw new Error("Browser errors: " + errors.join(" | "));
    console.log("typed 1,500, showed the QR code, the customer paid from the link, the register shows it paid");
    console.log("ok");
  } finally {
    if (browser) await browser.close();
    if (process.platform === "win32") spawnSync("taskkill", ["/pid", String(demo.pid), "/T", "/F"], { stdio: "ignore" });
    else demo.kill();
  }
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
