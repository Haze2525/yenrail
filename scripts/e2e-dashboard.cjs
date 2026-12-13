// The dashboard's refunds and "back to yen" in a real browser: start the local shop demo (a chain with two months of
// sales), open the dashboard in Japanese and in English with a browser wallet that is the shop's wallet, and check
// that the shop can refund part of a payment and send a JPYC EX redemption from the page, signing in its wallet, and
// that a wallet that is not the sender is refused before anything is signed. Screenshots: reports/dashboard/.
//
//   PLAYWRIGHT=<path to playwright> CHROME=<path to chrome> node scripts/e2e-dashboard.cjs
const fs = require("node:fs");
const path = require("node:path");
const { spawn } = require("node:child_process");
const { ethers } = require("ethers");

const ROOT = path.join(__dirname, "..");
const PORT = Number(process.env.PORT || 4184);
const CHAIN_PORT = Number(process.env.CHAIN_PORT || 8561);
const OUT = path.join(ROOT, "reports", "dashboard");
const KEY = "e2e-dashboard-key-0123456789";
const sleep = (ms) => new Promise((ok) => setTimeout(ok, ms));
const E = (n) => ethers.parseUnits(String(n), 18);

async function main() {
  const { chromium } = require(process.env.PLAYWRIGHT || "playwright");
  fs.mkdirSync(OUT, { recursive: true });
  const env = Object.assign({}, process.env, { PORT: String(PORT), WALLET_PORT: String(PORT + 1), CONSOLE_PORT: String(PORT + 2), CHAIN_PORT: String(CHAIN_PORT), API_KEY: KEY });
  const demo = spawn(process.execPath, [path.join(ROOT, "scripts", "shop-demo.cjs")], { cwd: ROOT, env, stdio: "ignore" });
  const base = `http://127.0.0.1:${PORT}`;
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
    const accounts = await provider.send("eth_accounts", []);
    const shop = accounts[1];
    const shopInfo = await api("/shop");
    const token = new ethers.Contract(shopInfo.token, ["function mint(address,uint256)", "function balanceOf(address) view returns (uint256)"], await provider.getSigner(9));
    const jpycEx = accounts[7]; // stands in for the address a JPYC EX booking shows

    browser = await chromium.launch(process.env.CHROME ? { executablePath: process.env.CHROME } : {});
    const errors = [];
    const results = [];
    for (const lang of ["ja", "en"]) {
      const J = lang === "ja";
      const ctx = await browser.newContext({ locale: J ? "ja-JP" : "en-US", viewport: { width: 1280, height: 900 }, deviceScaleFactor: 2 });
      // a browser wallet (EIP-1193) whose signatures come from the local chain's unlocked accounts
      let walletAccount = accounts[0]; // first the buyer's wallet: not the shop's, so it must be refused
      await ctx.exposeFunction("__rpc", async (method, params) => {
        if (method === "eth_requestAccounts" || method === "eth_accounts") return [walletAccount];
        return provider.send(method, params || []);
      });
      await ctx.addInitScript(() => {
        window.ethereum = { request: ({ method, params }) => window.__rpc(method, params) };
      });
      const page = await ctx.newPage();
      page.on("console", (m) => m.type() === "error" && errors.push(lang + ": " + m.text()));
      page.on("pageerror", (e) => errors.push(lang + ": " + String(e)));
      await page.goto(`${base}/pay/dashboard?lang=${lang}#key=${KEY}`);
      await page.locator("[data-focus='nav:refunds']").waitFor({ timeout: 20000 });

      // a paid payment to the shop's wallet, refunded in part from its drawer
      const paid = (await api("/payments?status=paid&limit=100")).data.find((p) => p.refunded === "0" && Number(p.amount) >= 800 && p.payer);
      if (!paid) throw new Error("No paid payment to refund");
      await page.locator("[data-focus='nav:payments']").click();
      await page.locator("#q").fill(paid.id);
      await page.locator(`[data-focus="row:${paid.id}"]`).click({ timeout: 15000 });
      await page.locator("[data-focus='refund:open']").click();
      await page.locator("[data-focus='refund:amount']").fill("100");
      await page.locator("[data-focus='refund:reason']").fill(J ? "一部の取り消し" : "Part cancelled");
      await page.getByRole("button", { name: J ? "返金を作る" : "Prepare refund" }).click();
      const panel = page.locator(".card.act");
      await panel.waitFor();
      // the buyer's wallet is connected: refused before anything is signed
      await panel.locator("[data-focus='act:sign']").click();
      await panel.locator(".err").waitFor();
      const refused = await panel.locator(".err").innerText();
      if (!refused.includes(shop.slice(0, 6)) && !refused.toLowerCase().includes(shop.toLowerCase().slice(0, 6))) throw new Error(lang + ": the wrong wallet was not named: " + refused);
      // the shop's wallet signs; the gas wallet sends
      walletAccount = shop;
      const payerBefore = await token.balanceOf(paid.payer);
      await panel.locator("[data-focus='act:sign']").click();
      await panel.getByText(J ? "送りました" : "Sent.", { exact: false }).waitFor({ timeout: 20000 });
      await panel.locator(".pill", { hasText: J ? "返金済み" : "Refunded" }).waitFor({ timeout: 20000 });
      const got = (await token.balanceOf(paid.payer)) - payerBefore;
      if (got !== E(100)) throw new Error(lang + ": the payer got " + ethers.formatUnits(got, 18) + ", not 100");
      await page.screenshot({ path: path.join(OUT, `refund-${lang}.png`) });
      await page.keyboard.press("Escape");
      await page.locator("[data-focus='nav:refunds']").click();
      await page.locator(".trow.act-row .pill", { hasText: J ? "返金済み" : "Refunded" }).first().waitFor();

      // back to yen: book 3,000 at "JPYC EX", prepare the transfer, sign it in the shop's wallet
      if ((await token.balanceOf(shop)) < E(4000)) await (await token.mint(shop, E(4000))).wait();
      const exBefore = await token.balanceOf(jpycEx);
      await page.locator("[data-focus='nav:yen']").click();
      await page.locator(".stats").waitFor();
      await page.locator("[data-focus='yen:to']").fill(jpycEx);
      await page.locator("[data-focus='yen:amount']").fill("3000");
      const d = new Date(Date.now() + 86400000);
      const pad = (n) => String(n).padStart(2, "0");
      await page.locator("[data-focus='yen:deadline']").fill(`${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`);
      await page.locator("[data-focus='yen:reference']").fill("R-" + lang);
      await page.getByRole("button", { name: J ? "送金を作る" : "Prepare transfer" }).click();
      await panel.waitFor();
      await page.screenshot({ path: path.join(OUT, `redeem-open-${lang}.png`) });
      await panel.locator("[data-focus='act:sign']").click();
      await panel.locator(".pill", { hasText: J ? "送金済み" : "Sent" }).waitFor({ timeout: 20000 });
      const sent = (await token.balanceOf(jpycEx)) - exBefore;
      if (sent !== E(3000)) throw new Error(lang + ": JPYC EX got " + ethers.formatUnits(sent, 18) + ", not 3000");
      await page.screenshot({ path: path.join(OUT, `redeem-sent-${lang}.png`) });
      // the events: the refund and the payments were told to the demo's webhook; one is sent again
      await page.locator("[data-focus='nav:events']").click();
      const firstEvent = page.locator(".trow.ev-row:not(.thead)").first();
      await firstEvent.waitFor({ timeout: 15000 });
      if (!(await page.locator(".trow.ev-row .mono", { hasText: "payment.refunded" }).count())) throw new Error(lang + ": no payment.refunded event listed");
      await firstEvent.click();
      await page.locator("[data-focus='ev:resend']").click();
      await page.locator(".ev-detail .ok").waitFor({ timeout: 15000 });
      await page.screenshot({ path: path.join(OUT, `events-${lang}.png`) });
      await page.locator("[data-focus='nav:yen']").click();
      await panel.waitFor().catch(() => {});
      // on a phone
      await page.setViewportSize({ width: 390, height: 844 });
      await page.screenshot({ path: path.join(OUT, `redeem-phone-${lang}.png`), fullPage: true });
      results.push(`${lang}: refund 100 of ${paid.id} (wrong wallet refused first), redemption 3000 sent, an event sent again`);
      await ctx.close();
    }
    if (errors.length) throw new Error("Browser errors: " + errors.join(" | "));
    console.log(results.join("\n") + "\nok");
  } finally {
    if (browser) await browser.close();
    demo.kill();
  }
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
