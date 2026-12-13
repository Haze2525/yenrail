// A buyer with yen and no JPYC, in a real browser: start the templates on a local chain, open the one-time shop as a
// wallet that holds no JPYC, and check that the pay button says how to get exactly what is missing at JPYC EX (with
// the wallet's address to register), that the buyer can sign first, and that the payment runs by itself when the JPYC
// arrives (here it is minted; for real it is issued by JPYC EX after the bank transfer). Screenshots: reports/yen/.
//
//   PLAYWRIGHT=<path to playwright> CHROME=<path to chrome> node scripts/e2e-yen.cjs
const fs = require("node:fs");
const path = require("node:path");
const { spawn } = require("node:child_process");
const { ethers } = require("ethers");

const ROOT = path.join(__dirname, "..");
const PORT = Number(process.env.PORT || 4195);
const CHAIN_PORT = Number(process.env.CHAIN_PORT || 8559);
const OUT = path.join(ROOT, "reports", "yen");
const BUYERS = { "ja-JP": 3, "en-US": 4 }; // test accounts the templates give no JPYC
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
    const cfg = await (await fetch(base + "/config.json")).json();
    const provider = new ethers.JsonRpcProvider(`http://127.0.0.1:${CHAIN_PORT}`, undefined, { cacheTimeout: -1 });
    const accounts = await provider.send("eth_accounts", []);
    const token = new ethers.Contract(cfg.token, ["function mint(address,uint256)", "function balanceOf(address) view returns (uint256)"], await provider.getSigner(9));

    browser = await chromium.launch(process.env.CHROME ? { executablePath: process.env.CHROME } : {});
    const results = [];
    const errors = [];
    for (const lang of ["ja-JP", "en-US"]) {
      const BUYER = BUYERS[lang];
      const buyer = accounts[BUYER];
      if ((await token.balanceOf(buyer)) !== 0n) throw new Error("The test buyer already holds JPYC");
      const page = await (await browser.newContext({ locale: lang, viewport: { width: 420, height: 1100 }, deviceScaleFactor: 2 })).newPage();
      page.on("console", (m) => m.type() === "error" && errors.push(m.text()));
      page.on("pageerror", (e) => errors.push(String(e)));
      await page.goto(base + "/one-time/");
      await page.waitForFunction(() => window.dev && window.Yenrail);
      // the first product, paid by a wallet with no JPYC
      await page.evaluate(async ([i, locale]) => {
        const api = "/one-time/api";
        const products = await (await fetch(api + "/products")).json();
        const { invoice } = await (await fetch(api + "/order", { method: "POST", body: JSON.stringify({ product: products[0].id }) })).json();
        document.getElementById("checkout").hidden = false;
        Yenrail.checkoutButton("#pay", { endpoint: api, invoice, provider: dev.wallet(i), pollMs: 1000, locale });
      }, [BUYER, lang.slice(0, 2)]);
      const pay = page.locator("#pay");
      await pay.locator("button[data-action=app]").click();
      await pay.locator("a", { hasText: lang === "ja-JP" ? "JPYC EX を開く" : "Open JPYC EX" }).waitFor({ timeout: 15000 }).catch(async (e) => {
        throw new Error(lang + ": no yen steps. The button says: " + (await pay.innerText()).replace(/\s+/g, " ") + " | " + errors.join(" | "));
      });
      const short = (await pay.innerText()).replace(/\s+/g, " ");
      for (const want of lang === "ja-JP" ? ["円で用意する", "足りない額: 1,200 円", "「発行」で 3,000 円を予約", "本人名義で振り込む", "1 回 3,000 円から", "15〜25 分", buyer] : ["Get it with yen", "Short by 1,200 JPYC", "Book 3,000 yen", "your own name", "3,000 yen or more", "15 to 25 minutes", buyer]) {
        if (!short.includes(want)) throw new Error(`${lang}: the yen steps do not say "${want}": ${short}`);
      }
      if ((await pay.locator("a", { hasText: lang === "ja-JP" ? "JPYC EX を開く" : "Open JPYC EX" }).getAttribute("href")) !== "https://ex.jpyc.co.jp/") throw new Error("The JPYC EX link is wrong");
      await page.screenshot({ path: path.join(OUT, `short-${lang}.png`), fullPage: true });

      // sign first; the payment waits for the JPYC
      await pay.locator("button[data-action=reserve]").click();
      await pay.locator("div", { hasText: lang === "ja-JP" ? "署名を受け取りました" : "Signed." }).first().waitFor({ timeout: 15000 });
      const reserved = (await pay.innerText()).replace(/\s+/g, " ");
      if (!reserved.includes(lang === "ja-JP" ? "円で用意する" : "Get it with yen")) throw new Error("The yen steps are not shown while the payment waits");
      await page.screenshot({ path: path.join(OUT, `reserved-${lang}.png`), fullPage: true });

      // the 3,000 booked reach the wallet (JPYC EX issues them after the bank transfer): the payment runs without the buyer
      const need = short.match(lang === "ja-JP" ? /足りない額: ([\d,]+) 円/ : /Short by ([\d,]+) JPYC/)[1].replace(/,/g, "");
      await (await token.mint(buyer, ethers.parseUnits("3000", 18))).wait();
      await pay.getByText(lang === "ja-JP" ? "支払い済み" : "Paid", { exact: true }).waitFor({ timeout: 40000 });
      await page.screenshot({ path: path.join(OUT, `paid-${lang}.png`), fullPage: true });
      const left = await token.balanceOf(buyer);
      if (left !== ethers.parseUnits(String(3000 - Number(need)), 18)) throw new Error(lang + ": the buyer holds " + ethers.formatUnits(left, 18) + " JPYC: the payment did not take exactly the price");
      results.push({ lang, need, left: ethers.formatUnits(left, 18) });
    }
    for (const r of results) console.log(JSON.stringify(r));
    if (errors.length) throw new Error("Console errors: " + errors.join(" | "));
    console.log("a buyer with yen: told what to get at JPYC EX, signed first, paid when it arrived");
  } finally {
    if (browser) await browser.close();
    app.kill();
  }
}

main().catch((e) => {
  console.error(e.message);
  process.exitCode = 1;
});
