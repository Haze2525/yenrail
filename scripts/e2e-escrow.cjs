// The escrow template's two pages in a real browser, on the local template runner (templates/run.cjs): the buyer
// orders, the seller agrees to the terms on their own page, the buyer pays, the seller delivers, the buyer confirms,
// and the seller is paid (less the fee). Screenshots: reports/escrow/.
//
//   PLAYWRIGHT=<path to playwright> CHROME=<path to chrome> node scripts/e2e-escrow.cjs
const fs = require("node:fs");
const path = require("node:path");
const { spawn, spawnSync } = require("node:child_process");
const { ethers } = require("ethers");

const ROOT = path.join(__dirname, "..");
const PORT = Number(process.env.PORT || 4200);
const CHAIN_PORT = Number(process.env.CHAIN_PORT || 8565);
const OUT = path.join(ROOT, "reports", "escrow");
const sleep = (ms) => new Promise((ok) => setTimeout(ok, ms));

async function main() {
  const { chromium } = require(process.env.PLAYWRIGHT || "playwright");
  fs.mkdirSync(OUT, { recursive: true });
  const env = Object.assign({}, process.env, { PORT: String(PORT), CHAIN_PORT: String(CHAIN_PORT) });
  const run = spawn(process.execPath, [path.join(ROOT, "templates", "run.cjs")], { cwd: ROOT, env, stdio: "ignore" });
  const base = `http://127.0.0.1:${PORT}`;
  let browser;
  try {
    for (let i = 0; ; i++) {
      if (await fetch(base + "/config.json").then((r) => r.ok, () => false)) break;
      if (i > 480) throw new Error("The template runner did not start");
      await sleep(500);
    }
    const cfg = await (await fetch(base + "/config.json")).json();
    const provider = new ethers.JsonRpcProvider(`http://127.0.0.1:${CHAIN_PORT}`, undefined, { cacheTimeout: -1 });
    const token = new ethers.Contract(cfg.token, ["function balanceOf(address) view returns (uint256)"], provider);
    const [, seller] = await provider.send("eth_accounts", []);

    browser = await chromium.launch(process.env.CHROME ? { executablePath: process.env.CHROME } : {});
    const errors = [];
    const ctx = await browser.newContext({ viewport: { width: 1100, height: 900 }, deviceScaleFactor: 2 });
    const watch = (page, name) => {
      page.on("console", (m) => m.type() === "error" && errors.push(name + ": " + m.text()));
      page.on("pageerror", (e) => errors.push(name + ": " + String(e)));
    };
    const buyer = await ctx.newPage();
    watch(buyer, "buyer");
    await buyer.goto(base + "/escrow/");
    await buyer.getByRole("button", { name: "Order" }).first().click();
    await buyer.getByText("Waiting for the seller to agree").waitFor({ timeout: 30000 });
    if (!/#order=ord_[0-9a-f]{32}$/.test(buyer.url())) throw new Error("The order link is not in the address: " + buyer.url());
    await buyer.screenshot({ path: path.join(OUT, "1-buyer-waiting.png"), fullPage: true });

    // the seller's page: the key arrives in the address, then leaves it
    const sellerPage = await ctx.newPage();
    watch(sellerPage, "seller");
    await sellerPage.goto(base + "/escrow/" + (await buyer.locator("#seller-link").getAttribute("href")));
    await sellerPage.getByRole("button", { name: "Agree to the terms" }).waitFor({ timeout: 30000 });
    if (sellerPage.url().includes("key=")) throw new Error("The seller key stayed in the address");
    await sellerPage.screenshot({ path: path.join(OUT, "2-seller-order.png"), fullPage: true });
    await sellerPage.getByRole("button", { name: "Agree to the terms" }).click();
    await sellerPage.getByText("Agreed. The buyer can pay now.").waitFor({ timeout: 30000 });

    // the buyer's page notices by itself, and pays
    await buyer.bringToFront();
    await buyer.getByText("The seller agreed. Pay to start the work.").waitFor({ timeout: 30000 });
    await buyer.getByRole("button", { name: "Pay", exact: true }).click();
    await buyer.getByText(/Paid into escrow \(deal \d+\), checked on chain/).waitFor({ timeout: 60000 });
    await buyer.screenshot({ path: path.join(OUT, "3-buyer-paid.png"), fullPage: true });

    // the seller delivers from the deal under the paid order; the buyer confirms and pays out
    await sellerPage.bringToFront();
    await sellerPage.getByRole("button", { name: "Mark as delivered" }).click({ timeout: 30000 });
    await sellerPage.getByText("Delivered, waiting for review").waitFor({ timeout: 30000 });
    await sellerPage.screenshot({ path: path.join(OUT, "4-seller-delivered.png"), fullPage: true });
    const before = await token.balanceOf(seller);
    await buyer.bringToFront();
    await buyer.locator("#deal").getByRole("button", { name: "Confirm and pay" }).click({ timeout: 30000 });
    await buyer.locator("#deal").getByText("Closed").waitFor({ timeout: 30000 });
    const got = (await token.balanceOf(seller)) - before;
    if (got !== ethers.parseUnits("9950", 18)) throw new Error("The seller got " + ethers.formatUnits(got, 18));
    await buyer.screenshot({ path: path.join(OUT, "5-buyer-closed.png"), fullPage: true });

    // a wrong key gets the sign-in form, not the orders
    const stranger = await ctx.newPage();
    await stranger.goto(base + "/escrow/seller.html#key=wrong-key-wrong-key-wrong");
    await stranger.locator("#signin:not([hidden])").waitFor({ timeout: 30000 });
    if (await stranger.locator("#orders-box").isVisible()) throw new Error("The orders showed with a wrong key");
    if (errors.length) throw new Error("Browser errors: " + errors.join(" | "));
    console.log("ordered, the seller agreed on their page, paid, delivered, confirmed: the seller got 9,950 JPYC (10,000 less the 0.5% fee)\nok");
  } finally {
    if (browser) await browser.close();
    // the runner starts a local chain of its own: stop the whole tree (on Windows a plain kill leaves the chain running)
    if (process.platform === "win32") spawnSync("taskkill", ["/pid", String(run.pid), "/T", "/F"], { stdio: "ignore" });
    else run.kill();
  }
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
