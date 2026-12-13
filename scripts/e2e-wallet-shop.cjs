// The passkey wallet as the shop's wallet, in a real browser: start the local shop demo, make a wallet, read its
// receiving key (xpub) and check it is the one the server would derive; pay three of its receiving addresses; refund
// from one of them through the dashboard, signed in the wallet's popup; then move what is left into the wallet.
// Screenshots: reports/wallet-shop/.
//
//   PLAYWRIGHT=<path to playwright> CHROME=<path to chrome> node scripts/e2e-wallet-shop.cjs
const fs = require("node:fs");
const path = require("node:path");
const { spawn, spawnSync } = require("node:child_process");
const { ethers } = require("ethers");
const { xpubFromPhrase, receivingWallets } = require("../server/receiving.cjs");

const ROOT = path.join(__dirname, "..");
const PORT = Number(process.env.PORT || 4194);
const CHAIN_PORT = Number(process.env.CHAIN_PORT || 8563);
const OUT = path.join(ROOT, "reports", "wallet-shop");
const KEY = "e2e-wallet-shop-key-0123456789";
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
    const ctx = await browser.newContext({ locale: "ja-JP", viewport: { width: 440, height: 900 }, deviceScaleFactor: 2 });
    const watch = (page, name) => {
      page.on("console", (m) => m.type() === "error" && errors.push(name + ": " + m.text()));
      page.on("pageerror", (e) => errors.push(name + ": " + String(e)));
    };
    // a wallet kept on this device (the passkey kind derives its key the same way, from the passkey)
    const wallet = await ctx.newPage();
    watch(wallet, "wallet");
    await wallet.goto(walletUrl + "?lang=ja");
    await wallet.locator("summary", { hasText: "パスキーが使えない時" }).click();
    await wallet.getByRole("button", { name: "この端末だけの財布を作成" }).click();
    await wallet.getByRole("button", { name: "お店の受け取り" }).click();
    const xpub = (await wallet.locator("[data-xpub]").textContent()).trim();
    const phrase = (await wallet.locator("[data-phrase]").textContent()).trim();
    if (xpubFromPhrase(phrase) !== xpub) throw new Error("The wallet's xpub is not the one its phrase makes");
    const addrs = receivingWallets(phrase, 3).map((w) => w.address);
    const me = await wallet.evaluate(() => JSON.parse(localStorage.getItem("ewallet.v1")).address);

    // three orders paid to receiving addresses 0, 1 and 2
    for (const [i, n] of [[0, 1000], [1, 500], [2, 300]]) await (await token.mint(addrs[i], E(n))).wait();
    await wallet.getByRole("button", { name: "戻る" }).click();
    await wallet.getByRole("button", { name: "お店の受け取り" }).click();
    await wallet.locator("[data-shop-total]", { hasText: "1,800 JPYC" }).waitFor({ timeout: 30000 });
    await wallet.screenshot({ path: path.join(OUT, "shop-ja.png"), fullPage: true });

    // a refund from receiving address 2, signed in the wallet's popup from the dashboard
    const paid = (await api("/payments?status=paid&limit=100")).data.find((p) => p.refunded === "0" && Number(p.amount) >= 800 && p.payer);
    const refund = await api("/refunds", { method: "POST", body: { payment: paid.id, amount: "100", reason: "e2e", from: addrs[2] } });
    const dash = await ctx.newPage();
    watch(dash, "dashboard");
    await dash.setViewportSize({ width: 1280, height: 900 });
    await dash.goto(`${base}/pay/dashboard?lang=ja#key=${KEY}`);
    await dash.locator("[data-focus='nav:refunds']").click();
    await dash.locator(`[data-focus='act-row:${refund.id}']`).click();
    const payerBefore = await token.balanceOf(paid.payer);
    const [popup] = await Promise.all([ctx.waitForEvent("page"), dash.locator("[data-focus='act:passkey']").click()]);
    watch(popup, "popup");
    await popup.getByText("お店の受け取りアドレスから送ります").waitFor({ timeout: 30000 });
    const shown = (await popup.locator("main").innerText()).replace(/\s+/g, " ");
    if (!shown.includes("注文用 #2") || !shown.includes("100 JPYC") || !shown.includes(paid.payer)) throw new Error("The popup does not show the refund: " + shown);
    await popup.screenshot({ path: path.join(OUT, "popup-refund-ja.png") });
    await popup.getByRole("button", { name: "承認" }).click();
    await dash.locator(".card.act .pill", { hasText: "返金済み" }).waitFor({ timeout: 30000 });
    if ((await token.balanceOf(paid.payer)) - payerBefore !== E(100)) throw new Error("The payer did not get 100 back");
    if ((await token.balanceOf(addrs[2])) !== E(200)) throw new Error("Address 2 should hold 200 after the refund");
    await dash.screenshot({ path: path.join(OUT, "dashboard-refunded-ja.png") });

    // send 400 from the wallet, which holds nothing itself: one receiving address pays all of it (the smallest that
    // covers 400 and the fee: #1 with 500), never two together
    const dest = ethers.Wallet.createRandom().address;
    await wallet.bringToFront();
    await wallet.getByRole("button", { name: "戻る" }).click();
    await wallet.getByRole("button", { name: "送金", exact: true }).click();
    await wallet.getByLabel("宛先").fill(dest);
    await wallet.getByLabel("金額").fill("400");
    await wallet.getByRole("button", { name: "送金", exact: true }).click();
    await wallet.locator("[data-sent-from]", { hasText: "注文用 #1" }).waitFor({ timeout: 60000 });
    if ((await token.balanceOf(dest)) !== E(400)) throw new Error("The recipient did not get 400");
    if ((await token.balanceOf(addrs[0])) !== E(1000) || (await token.balanceOf(addrs[2])) !== E(200)) throw new Error("Another address was touched");
    const fromOne = E(500) - (await token.balanceOf(addrs[1]));
    await wallet.screenshot({ path: path.join(OUT, "sent-from-one-ja.png"), fullPage: true });

    // move what is left into the wallet: 1000 + what #1 kept + 200, less the relay's fee per address
    const before = await token.balanceOf(me);
    await wallet.getByRole("button", { name: "戻る" }).click();
    await wallet.getByRole("button", { name: "お店の受け取り" }).click();
    await wallet.locator("[data-shop-total]", { hasText: Number(ethers.formatUnits(E(1700) - fromOne, 18)).toLocaleString("en-US") + " JPYC" }).waitFor({ timeout: 30000 });
    await wallet.locator("[data-redeem-note]").waitFor(); // each address can be redeemed on its own
    await wallet.locator("summary", { hasText: "この財布にまとめる" }).click();
    await wallet.getByRole("button", { name: "この財布にまとめる", exact: true }).click();
    await wallet.getByText("3 個のアドレスからまとめました").waitFor({ timeout: 60000 });
    const got = (await token.balanceOf(me)) - before;
    const left = await Promise.all(addrs.map((a) => token.balanceOf(a)));
    if (left.some((v) => v !== 0n)) throw new Error("A receiving address still holds something: " + left.map(String).join(","));
    if (got < E(1690) - fromOne || got > E(1700) - fromOne) throw new Error("The wallet got " + ethers.formatUnits(got, 18));
    await wallet.screenshot({ path: path.join(OUT, "swept-ja.png"), fullPage: true });
    if (errors.length) throw new Error("Browser errors: " + errors.join(" | "));
    console.log(`xpub matches the phrase; refund 100 from order address #2 signed in the popup; moved ${ethers.formatUnits(got, 18)} JPYC from 3 addresses\nok`);
  } finally {
    if (browser) await browser.close();
    // the runner starts a local chain of its own: stop the whole tree (on Windows a plain kill leaves the chain running)
    if (process.platform === "win32") spawnSync("taskkill", ["/pid", String(demo.pid), "/T", "/F"], { stdio: "ignore" });
    else demo.kill();
  }
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
