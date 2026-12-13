// A short video of the register for social posts: the real pages, recorded while they are used (a tablet and the
// customer's phone on a soft background, a pointer that moves, one line of caption per step). 1920x1080, H.264.
//
//   PLAYWRIGHT=<path to playwright> CHROME=<path to chrome> node scripts/record-social.cjs [out.mp4]
//
// Needs Playwright, Chrome and ffmpeg. Starts the local shop demo (a throwaway chain): nothing real moves.
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawn, spawnSync } = require("node:child_process");
const { ethers } = require("ethers");

const ROOT = path.join(__dirname, "..");
const PORT = Number(process.env.PORT || 4234);
const CHAIN_PORT = Number(process.env.CHAIN_PORT || 8586);
const KEY = "record-social-key-0123456789";
const OUT = path.resolve(process.argv[2] || path.join(ROOT, "docs", "img", "register-social.mp4"));
const sleep = (ms) => new Promise((ok) => setTimeout(ok, ms));
const E = (n) => ethers.parseUnits(String(n), 18);
const ZOOM = 1.5; // the pages are drawn 1.5 times larger, so the video stays sharp at 1080p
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
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "yenrail-social-"));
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

    // the stills: background, the two rounded masks, the captions
    const still = await browser.newPage({ viewport: { width: W, height: H } });
    const shot = async (html, file, opts = {}) => {
      await still.setViewportSize({ width: opts.w || W, height: opts.h || H });
      await still.setContent(`<html><body style="margin:0;${opts.body || ""}">${html}</body></html>`);
      await still.screenshot({ path: file, omitBackground: !!opts.clear });
      return file;
    };
    const font = `font-family:'Noto Sans JP','Yu Gothic UI','Meiryo',sans-serif`;
    const bg = await shot(`<div style="width:${W}px;height:${H}px;background:#f1eee6;position:relative;overflow:hidden">
      <div style="position:absolute;width:900px;height:900px;border-radius:50%;left:-260px;top:-300px;background:radial-gradient(closest-side,#e3d9c2,transparent)"></div>
      <div style="position:absolute;width:1000px;height:1000px;border-radius:50%;right:-320px;bottom:-420px;background:radial-gradient(closest-side,#d9dfe6,transparent)"></div>
      <div style="position:absolute;left:${TAB_AT.x - 14}px;top:${TAB_AT.y - 14}px;width:${TAB.w + 28}px;height:${TAB.h + 28}px;border-radius:38px;background:#16181d;box-shadow:0 30px 80px rgba(22,24,29,.28)"></div>
      <div style="position:absolute;left:${PH_AT.x - 12}px;top:${PH_AT.y - 12}px;width:${PH.w + 24}px;height:${PH.h + 24}px;border-radius:52px;background:#16181d;box-shadow:0 30px 80px rgba(22,24,29,.28)"></div>
    </div>`, path.join(tmp, "bg.png"));
    const mask = (w, h, r, name) => shot(`<div style="width:${w}px;height:${h}px;border-radius:${r}px;background:#fff"></div>`, path.join(tmp, name), { w, h, body: "background:#000" });
    const tabMask = await mask(TAB.w, TAB.h, 26, "mt.png");
    const phMask = await mask(PH.w, PH.h, 42, "mp.png");
    const caption = (n, text, name, big) => shot(`<div style="width:${W}px;height:${H}px;display:flex;align-items:flex-end;justify-content:center">
      <div style="margin-bottom:${big ? 60 : 30}px;display:flex;align-items:center;gap:${big ? 0 : 18}px;background:#16181d;color:#fff;border-radius:999px;padding:${big ? "26px 54px" : "16px 34px 16px 18px"};${font};font-weight:700;font-size:${big ? 58 : 40}px;box-shadow:0 14px 40px rgba(22,24,29,.35)">
        ${big ? "" : `<span style="display:inline-flex;width:54px;height:54px;border-radius:50%;background:#c8922a;align-items:center;justify-content:center;font-size:32px">${n}</span>`}<span>${text}</span></div></div>`, path.join(tmp, name), { clear: true });
    const caps = [
      await caption(1, "お店が金額を打つ", "c1.png"),
      await caption(2, "QR コードが出る", "c2.png"),
      await caption(3, "お客さんがスマホで読んで払う", "c3.png"),
      await caption(4, "その場でお店に届く", "c4.png"),
      await caption(0, "決済手数料は 1 回 5 円　審査なし", "c5.png", true),
    ];
    await still.close();

    const ctx = async (size, dir) => {
      const c = await browser.newContext({ locale: "ja-JP", viewport: { width: size.w, height: size.h }, recordVideo: { dir, size: { width: size.w, height: size.h } } });
      await c.addInitScript(POINTER);
      return c;
    };
    // the customer's wallet is set up first, in a context that is not recorded; its storage carries over
    const prep = await browser.newContext({ locale: "ja-JP", viewport: { width: PH.w, height: PH.h } });
    const pp = await prep.newPage();
    await pp.goto(walletUrl + "?lang=ja");
    await pp.locator("summary", { hasText: "パスキーが使えない時" }).click();
    await pp.getByRole("button", { name: "この端末だけの財布を作成" }).click();
    const me = await pp.evaluate(() => JSON.parse(localStorage.getItem("ewallet.v1")).address);
    await (await token.mint(me, E(3000))).wait();
    const state = await prep.storageState();
    await prep.close();

    const shopCtx = await browser.newContext({ locale: "ja-JP", viewport: { width: TAB.w, height: TAB.h }, recordVideo: { dir: path.join(tmp, "vs"), size: { width: TAB.w, height: TAB.h } } });
    await shopCtx.addInitScript(POINTER);
    const phoneCtx = await browser.newContext({ locale: "ja-JP", viewport: { width: PH.w, height: PH.h }, storageState: state, recordVideo: { dir: path.join(tmp, "vp"), size: { width: PH.w, height: PH.h } } });
    await phoneCtx.addInitScript(POINTER);
    const tShop = Date.now();
    const shop = await shopCtx.newPage();
    const tPhone = Date.now();
    const phone = await phoneCtx.newPage();
    await Promise.all([shop.goto(`${base}/pay/register#key=${KEY}`), phone.goto(walletUrl + "?lang=ja")]);
    await shop.waitForSelector("[data-key='1']");
    await phone.waitForSelector("text=3,000");
    await sleep(600);

    const marks = {};
    const mark = (k) => (marks[k] = Date.now());
    const press = async (page, locator, wait = 220) => {
      const b = await locator.boundingBox();
      await page.mouse.move(b.x + b.width / 2, b.y + b.height / 2, { steps: 14 });
      await sleep(90);
      await page.mouse.down();
      await sleep(70);
      await page.mouse.up();
      await sleep(wait);
    };
    mark("start");
    await shop.mouse.move(TAB.w / 2, TAB.h * 0.8);
    for (const d of ["1", "5", "0", "0"]) await press(shop, shop.locator(`[data-key="${d}"]`));
    await sleep(500);
    mark("qr");
    await press(shop, shop.locator("[data-action=show]"), 0);
    const url = await (await shop.waitForSelector("img[data-qr]", { timeout: 30000 })).getAttribute("data-url");
    await sleep(1500);
    mark("scan");
    await phone.goto(url);
    const payBtn = phone.locator("button.primary:has-text('支払い')");
    await payBtn.waitFor();
    await sleep(1100);
    await press(phone, payBtn, 0);
    await phone.waitForSelector("text=支払いました", { timeout: 30000 });
    await shop.locator("[data-paid]", { hasText: "1,500" }).waitFor({ timeout: 60000 });
    mark("paid");
    await sleep(1800);
    mark("fee");
    await sleep(2800);
    mark("end");

    const vShop = await shop.video().path();
    const vPhone = await phone.video().path();
    await shopCtx.close();
    await phoneCtx.close();

    // one picture: the background, the two screens with rounded corners, a caption per step
    const s = (k) => (marks[k] - marks.start) / 1000;
    const total = s("end");
    const win = [[0, s("qr")], [s("qr"), s("scan")], [s("scan"), s("paid")], [s("paid"), s("fee")], [s("fee"), total]];
    const inputs = ["-loop", "1", "-t", String(total), "-i", bg,
      "-ss", String((marks.start - tShop) / 1000), "-t", String(total), "-i", vShop,
      "-ss", String((marks.start - tPhone) / 1000), "-t", String(total), "-i", vPhone,
      "-loop", "1", "-t", String(total), "-i", tabMask, "-loop", "1", "-t", String(total), "-i", phMask];
    for (const c of caps) inputs.push("-loop", "1", "-t", String(total), "-i", c);
    let f = `[1:v]fps=30,scale=${TAB.w}:${TAB.h},format=rgba[t0];[3:v]format=gray[tm];[t0][tm]alphamerge[t];` +
      `[2:v]fps=30,scale=${PH.w}:${PH.h},format=rgba[p0];[4:v]format=gray[pm];[p0][pm]alphamerge[p];` +
      `[0:v]fps=30[b];[b][t]overlay=${TAB_AT.x}:${TAB_AT.y}[b1];[b1][p]overlay=${PH_AT.x}:${PH_AT.y}[x0];`;
    win.forEach(([a, b], i) => {
      f += `[x${i}][${5 + i}:v]overlay=0:0:enable='between(t,${a.toFixed(2)},${b.toFixed(2)})'[x${i + 1}];`;
    });
    f += `[x${win.length}]format=yuv420p[v]`;
    fs.mkdirSync(path.dirname(OUT), { recursive: true });
    const r = spawnSync("ffmpeg", ["-y", "-loglevel", "error", ...inputs, "-filter_complex", f, "-map", "[v]", "-t", String(total), "-c:v", "libx264", "-preset", "slow", "-crf", "18", "-movflags", "+faststart", OUT], { encoding: "utf8" });
    if (r.status !== 0) throw new Error("ffmpeg: " + r.stderr);
    console.log(`wrote ${OUT} (${total.toFixed(1)} s)`);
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
