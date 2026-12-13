// The demo shop's checkout recorded while it is used (the shop page and the wallet's popup), as numbered frames.
//
//   PLAYWRIGHT=<path to playwright> CHROME=<path to chrome> node scripts/record-online.cjs <out dir>
//
// Needs Playwright, Chrome and ffmpeg. Starts the local shop demo (a throwaway chain): nothing real moves.
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawn, spawnSync } = require("node:child_process");
const { ethers } = require("ethers");

const ROOT = path.join(__dirname, "..");
const PORT = Number(process.env.PORT || 4244);
const CHAIN_PORT = Number(process.env.CHAIN_PORT || 8596);
const KEY = "record-online-key-0123456789";
const OUT = path.resolve(process.argv[2]);
const sleep = (ms) => new Promise((ok) => setTimeout(ok, ms));
const E = (n) => ethers.parseUnits(String(n), 18);
const ZOOM = 1; // the pages are drawn 1.5 times larger, so the video stays sharp at 1080p
const TAB = { w: 780, h: 960 }; // the shop's tablet
const PH = { w: 480, h: 960 }; // the customer's phone
const W = 1920, H = 1080;
const TAB_AT = { x: 250, y: 44 }, PH_AT = { x: 1190, y: 44 };

// a pointer the recording can see, and a ring where it clicks
const POINTER = `(() => {
  const mk = () => {
    if (document.getElementById('__ptr') || !document.body) return;
    const p = document.createElement('div');
    p.id = '__ptr';
    p.style.cssText = 'position:fixed;left:-100px;top:-100px;width:26px;height:26px;z-index:2147483647;pointer-events:none;transition:left .05s linear,top .05s linear';
    p.innerHTML = '<svg viewBox="0 0 24 24" width="26" height="26"><path d="M4 2l15 9-7 1.5L9 20z" fill="#16181d" stroke="#fff" stroke-width="1.6" stroke-linejoin="round"/></svg>';
    document.body.appendChild(p);
    addEventListener('mousemove', (e) => { p.style.left = e.clientX + 'px'; p.style.top = e.clientY + 'px'; }, true);
    addEventListener('mousedown', (e) => {
      const r = document.createElement('div');
      r.style.cssText = 'position:fixed;z-index:2147483646;pointer-events:none;border-radius:50%;border:3px solid #c8922a;width:16px;height:16px;left:' + (e.clientX - 8) + 'px;top:' + (e.clientY - 8) + 'px;opacity:.9;transition:all .45s ease-out';
      document.body.appendChild(r);
      requestAnimationFrame(() => { r.style.width = '64px'; r.style.height = '64px'; r.style.left = (e.clientX - 32) + 'px'; r.style.top = (e.clientY - 32) + 'px'; r.style.opacity = '0'; });
      setTimeout(() => r.remove(), 600);
    }, true);
  };
  if (document.body) mk(); else addEventListener('DOMContentLoaded', mk);
  const z = () => { if (document.documentElement) document.documentElement.style.zoom = '${ZOOM}'; };
  z(); addEventListener('DOMContentLoaded', z);
})();`;

async function main() {
  const { chromium } = require(process.env.PLAYWRIGHT || "playwright");
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "yenrail-online-"));
  const env = Object.assign({}, process.env, { PORT: String(PORT), WALLET_PORT: String(PORT + 1), CONSOLE_PORT: String(PORT + 2), CHAIN_PORT: String(CHAIN_PORT), API_KEY: KEY, DEMO_HISTORY: "0" });
  const demo = spawn(process.execPath, [path.join(ROOT, "scripts", "shop-demo.cjs")], { cwd: ROOT, env, stdio: "ignore" });
  const base = `http://127.0.0.1:${PORT}`;
  const walletUrl = `http://localhost:${PORT + 1}/`;
  const api = async (p) => {
    const r = await fetch(base + "/pay/v1" + p, { headers: { authorization: "Bearer " + KEY } });
    if (!r.ok) throw new Error(p + ": " + r.status);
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
    const token = new ethers.Contract((await api("/shop")).token, ["function mint(address,uint256)"], await provider.getSigner(9));
    browser = await chromium.launch(process.env.CHROME ? { executablePath: process.env.CHROME } : {});
    const prep = await browser.newContext({ locale: "ja-JP", viewport: { width: 480, height: 800 } });
    const pp = await prep.newPage();
    await pp.goto(walletUrl + "?lang=ja");
    await pp.locator("summary", { hasText: "パスキーが使えない時" }).click();
    await pp.getByRole("button", { name: "この端末だけの財布を作成" }).click();
    const me = await pp.evaluate(() => JSON.parse(localStorage.getItem("ewallet.v1")).address);
    await (await token.mint(me, E(30000))).wait();
    const state = await prep.storageState();
    await prep.close();

    const W = 900, H = 562, PW = 440, PHH = 562;
    const ctx = await browser.newContext({ locale: "ja-JP", viewport: { width: W, height: H }, storageState: state, recordVideo: { dir: path.join(tmp, "v"), size: { width: W, height: H } } });
    await ctx.addInitScript(POINTER);
    // the video shows the products and the checkout only: the demo's own notes are left out of the picture
    await ctx.addInitScript(() => addEventListener('DOMContentLoaded', () => { const st = document.createElement('style'); st.textContent = '[data-t=lead],section:has(#balances),section:has(#snippet){display:none!important}'; document.head.append(st); }));
    const t0 = Date.now();
    const shop = await ctx.newPage();
    await shop.goto(base + "/?lang=ja&app=0");
    await shop.waitForSelector("button:has-text('購入')");
    await sleep(500);
    const marks = {};
    const mark = (k) => (marks[k] = Date.now());
    const press = async (page, locator, wait = 300) => {
      await locator.scrollIntoViewIfNeeded();
      const b = await locator.boundingBox();
      await page.mouse.move(b.x + b.width / 2, b.y + b.height / 2, { steps: 18 });
      await sleep(120);
      await page.mouse.down();
      await sleep(70);
      await page.mouse.up();
      await sleep(wait);
    };
    mark("start");
    await shop.mouse.move(W / 2, H / 2);
    await sleep(900);
    await press(shop, shop.locator("button:has-text('購入')").first());
    await shop.waitForSelector("[data-action=passkey]");
    await sleep(900);
    const tPop = Date.now();
    const [popup] = await Promise.all([ctx.waitForEvent("page"), press(shop, shop.locator("[data-action=passkey]"), 0)]);
    await popup.setViewportSize({ width: PW, height: PHH });
    mark("popup");
    const ok = popup.locator("button:has-text('承認')");
    await ok.waitFor({ timeout: 30000 });
    await sleep(1200);
    await press(popup, ok, 0);
    mark("approved");
    await shop.waitForSelector("text=支払い済み", { timeout: 60000 });
    mark("paid");
    await sleep(2200);
    mark("end");
    const vShop = await shop.video().path();
    const vPop = await popup.video().path().catch(() => null);
    await ctx.close();
    fs.mkdirSync(path.join(OUT, "shop"), { recursive: true });
    fs.mkdirSync(path.join(OUT, "pop"), { recursive: true });
    const total = (marks.end - marks.start) / 1000;
    const ff = (args) => { const r = spawnSync("ffmpeg", ["-y", "-loglevel", "error", ...args], { encoding: "utf8" }); if (r.status !== 0) throw new Error("ffmpeg: " + r.stderr); };
    ff(["-ss", String((marks.start - t0) / 1000), "-t", String(total), "-i", vShop, "-vf", "fps=30", "-q:v", "2", path.join(OUT, "shop", "%04d.jpg")]);
    if (vPop) ff(["-i", vPop, "-vf", `fps=30,crop=${PW}:${PHH}:0:0`, "-q:v", "2", path.join(OUT, "pop", "%04d.jpg")]);
    const info = { total, popStart: (tPop - marks.start) / 1000, popup: (marks.popup - marks.start) / 1000, approved: (marks.approved - marks.start) / 1000, paid: (marks.paid - marks.start) / 1000 };
    fs.writeFileSync(path.join(OUT, "online.json"), JSON.stringify(info));
    console.log(JSON.stringify(info));
  } finally {
    if (browser) await browser.close().catch(() => {});
    demo.kill();
    if (process.platform === "win32") spawnSync("taskkill", ["/pid", String(demo.pid), "/T", "/F"]);
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

main().catch((e) => {
  console.error(e.message || e);
  process.exit(1);
});
