// The "any coin" template in a real browser: start the templates on a local chain, open the page, and pay one
// invoice in each coin (the chain's coin, a token, JPYC by signature). Screenshots go to reports/any-coin/.
//
//   PLAYWRIGHT=<path to playwright> CHROME=<path to chrome> node scripts/e2e-any-coin.cjs
//
// Needs Playwright and a Chrome; neither is a dependency of this package (set PLAYWRIGHT to its folder if it is not installed next to this package).
const fs = require("node:fs");
const path = require("node:path");
const { spawn } = require("node:child_process");

const ROOT = path.join(__dirname, "..");
const PORT = Number(process.env.PORT || 4194);
const CHAIN_PORT = Number(process.env.CHAIN_PORT || 8558);
const OUT = path.join(ROOT, "reports", "any-coin");
const sleep = (ms) => new Promise((ok) => setTimeout(ok, ms));

async function main() {
  const { chromium } = require(process.env.PLAYWRIGHT || "playwright");
  fs.mkdirSync(OUT, { recursive: true });
  const app = spawn(process.execPath, [path.join(ROOT, "templates", "run.cjs")], { cwd: ROOT, env: Object.assign({}, process.env, { PORT: String(PORT), CHAIN_PORT: String(CHAIN_PORT) }), stdio: "ignore" });
  const base = `http://127.0.0.1:${PORT}`;
  let browser;
  try {
    for (let i = 0; ; i++) {
      if (await fetch(base + "/config.json").then((r) => r.ok, () => false)) break;
      if (i > 240) throw new Error("The templates did not start");
      await sleep(500);
    }
    browser = await chromium.launch(process.env.CHROME ? { executablePath: process.env.CHROME } : {});
    const errors = [];
    const results = [];
    for (const [lang, coins] of [["ja-JP", ["POL", "WETH", "JPYC"]], ["en-US", ["POL"]]]) {
      const page = await (await browser.newContext({ locale: lang, viewport: { width: 420, height: 900 }, deviceScaleFactor: 2 })).newPage();
      page.on("console", (m) => m.type() === "error" && errors.push(m.text()));
      page.on("pageerror", (e) => errors.push(String(e)));
      for (const coin of coins) {
        await page.goto(base + "/any-coin/");
        await page.locator("#products button").first().click();
        const option = page.locator("#pay button", { hasText: coin });
        await option.waitFor({ timeout: 15000 });
        const offered = (await page.locator("#pay").innerText()).replace(/\s+/g, " ");
        if (coin === coins[0]) await page.screenshot({ path: path.join(OUT, `choose-${lang}.png`) });
        await option.click();
        await page.locator("#pay", { hasText: lang === "ja-JP" ? "支払い済み" : "Paid" }).waitFor({ timeout: 30000 });
        const done = (await page.locator("#pay").innerText()).replace(/\s+/g, " ");
        await page.screenshot({ path: path.join(OUT, `paid-${coin}-${lang}.png`) });
        results.push({ lang, coin, offered, done });
      }
      // the shop's own record of what it was paid, from the local event list
      const log = await (await fetch(base + "/dev/events")).json();
      results.push({ lang, log: log.filter((l) => l.includes("yen in")).slice(0, coins.length) });
    }
    for (const r of results) console.log(JSON.stringify(r));
    if (errors.length) throw new Error("Console errors: " + errors.join(" | "));
    console.log("any coin, in a browser: every payment went through");
  } finally {
    if (browser) await browser.close();
    app.kill();
  }
}

main().catch((e) => {
  console.error(e.message || e);
  process.exit(1);
});
