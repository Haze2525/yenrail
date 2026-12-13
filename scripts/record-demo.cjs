// The pictures in the README, made from the real pages on the local shop demo: the register (shop tablet and the
// customer's phone, frame by frame, as a GIF) and the dashboard. Needs Playwright, Chrome and ffmpeg.
//
//   PLAYWRIGHT=<path to playwright> CHROME=<path to chrome> node scripts/record-demo.cjs
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawn, spawnSync } = require("node:child_process");
const { ethers } = require("ethers");

const ROOT = path.join(__dirname, "..");
const PORT = Number(process.env.PORT || 4224);
const CHAIN_PORT = Number(process.env.CHAIN_PORT || 8576);
const OUT = path.join(ROOT, "docs", "img");
const KEY = "record-demo-key-0123456789";
const sleep = (ms) => new Promise((ok) => setTimeout(ok, ms));
const E = (n) => ethers.parseUnits(String(n), 18);

async function main() {
  const { chromium } = require(process.env.PLAYWRIGHT || "playwright");
  fs.mkdirSync(OUT, { recursive: true });
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "yenrail-rec-"));
  const env = Object.assign({}, process.env, { PORT: String(PORT), WALLET_PORT: String(PORT + 1), CONSOLE_PORT: String(PORT + 2), CHAIN_PORT: String(CHAIN_PORT), API_KEY: KEY, DEMO_HISTORY: "1" });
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
    const H = 640;
    const shop = await (await browser.newContext({ locale: "ja-JP", viewport: { width: 520, height: H } })).newPage();
    const phone = await (await browser.newContext({ locale: "ja-JP", viewport: { width: 380, height: H } })).newPage();
    let n = 0;
    const frames = [];
    const frame = async (hold) => {
      const a = path.join(tmp, `s${n}.png`);
      const b = path.join(tmp, `p${n}.png`);
      const c = path.join(tmp, `f${String(n).padStart(2, "0")}.png`);
      await shop.screenshot({ path: a });
      await phone.screenshot({ path: b });
      // the tablet and the phone side by side, with a gap between them
      const r = spawnSync("ffmpeg", ["-y", "-loglevel", "error", "-i", a, "-i", b, "-filter_complex", "[0]pad=iw+24:ih:0:0:color=white[l];[l][1]hstack=inputs=2", c]);
      if (r.status !== 0) throw new Error("ffmpeg: " + r.stderr);
      frames.push({ file: c, hold });
      n++;
    };

    // the customer's wallet, with JPYC in it
    await phone.goto(walletUrl + "?lang=ja");
    await phone.locator("summary", { hasText: "パスキーが使えない時" }).click();
    await phone.getByRole("button", { name: "この端末だけの財布を作成" }).click();
    const me = await phone.evaluate(() => JSON.parse(localStorage.getItem("ewallet.v1")).address);
    await (await token.mint(me, E(3000))).wait();
    await phone.reload();
    await phone.waitForSelector("text=3,000");

    await shop.goto(`${base}/pay/register#key=${KEY}`);
    await shop.waitForSelector("[data-key='1']");
    await frame(1.2);
    for (const d of ["1", "5", "0", "0"]) {
      await shop.click(`[data-key="${d}"]`);
      await frame(0.35);
    }
    await frame(0.6);
    await shop.click("[data-action=show]");
    const url = await (await shop.waitForSelector("img[data-qr]", { timeout: 30000 })).getAttribute("data-url");
    await frame(1.6);
    await phone.goto("about:blank");
    await phone.goto(url);
    await phone.waitForSelector("button.primary:has-text('支払い')");
    await frame(1.8);
    await phone.click("button.primary:has-text('支払い')");
    await phone.waitForSelector("text=支払いました", { timeout: 30000 });
    await frame(1.2);
    await shop.locator("[data-paid]", { hasText: "1,500" }).waitFor({ timeout: 60000 });
    await frame(3);

    const list = path.join(tmp, "list.txt");
    fs.writeFileSync(list, frames.map((f) => `file '${f.file.split(path.sep).join("/")}'\nduration ${f.hold}`).join("\n") + `\nfile '${frames[frames.length - 1].file.split(path.sep).join("/")}'\n`);
    const gif = spawnSync("ffmpeg", ["-y", "-loglevel", "error", "-f", "concat", "-safe", "0", "-i", list, "-vf", "split[a][b];[a]palettegen=max_colors=64[p];[b][p]paletteuse=dither=none", "-loop", "0", path.join(OUT, "register.gif")]);
    if (gif.status !== 0) throw new Error("ffmpeg: " + gif.stderr);
    // the same frames as a video for social posts (H.264, 1280x720, white around the frames)
    const mp4 = spawnSync("ffmpeg", ["-y", "-loglevel", "error", "-f", "concat", "-safe", "0", "-i", list, "-vf", "scale=1280:720:force_original_aspect_ratio=decrease,pad=1280:720:(ow-iw)/2:(oh-ih)/2:color=white,fps=30,format=yuv420p", "-c:v", "libx264", "-preset", "slow", "-crf", "18", "-movflags", "+faststart", path.join(OUT, "register.mp4")]);
    if (mp4.status !== 0) throw new Error("ffmpeg: " + mp4.stderr);

    // the dashboard, with the demo's two months of sales
    const dash = await (await browser.newContext({ locale: "ja-JP", viewport: { width: 1280, height: 800 } })).newPage();
    await dash.goto(`${base}/pay/dashboard?lang=ja#key=${KEY}`);
    await dash.locator("[data-focus='nav:refunds']").waitFor({ timeout: 30000 });
    await sleep(2500);
    await dash.screenshot({ path: path.join(OUT, "dashboard.png") });
    console.log("wrote docs/img/register.gif, docs/img/register.mp4 and docs/img/dashboard.png");
  } finally {
    if (browser) await browser.close();
    if (process.platform === "win32") spawnSync("taskkill", ["/pid", String(demo.pid), "/T", "/F"], { stdio: "ignore" });
    else demo.kill();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
