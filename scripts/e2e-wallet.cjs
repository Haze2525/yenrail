// Browser check of the passkey wallet against the running shop demo (npm run demo:shop), with virtual passkeys
// (Chrome DevTools WebAuthn, PRF on). Not part of `npm test`: it needs Playwright and a Chromium.
//   PLAYWRIGHT=<playwright module path> CHROME=<chrome.exe> node scripts/e2e-wallet.cjs <outDir>
// Writes each step to <outDir>/e2e-wallet.log as it goes, and screenshots next to it.
const fs = require("node:fs");
const path = require("node:path");
const pw = require(process.env.PLAYWRIGHT || "playwright");

const SHOP = process.env.SHOP_URL || "http://127.0.0.1:4174";
const WALLET = process.env.WALLET_URL || "http://localhost:4175/";
const out = path.resolve(process.argv[2] || ".");
fs.mkdirSync(out, { recursive: true });
const logFile = path.join(out, "e2e-wallet.log");
fs.writeFileSync(logFile, "");
const log = (...a) => {
  console.log(...a);
  fs.appendFileSync(logFile, a.join(" ") + "\n");
};
const errors = [];
const watch = (page, name) => {
  page.on("console", (m) => m.type() === "error" && errors.push(`${name}: ${m.text()}`));
  page.on("pageerror", (e) => errors.push(`${name}: ${e.message}`));
};
const shot = (page, name) => page.screenshot({ path: path.join(out, name + ".png") });

async function passkeys(page, credential) {
  const cdp = await page.context().newCDPSession(page);
  await cdp.send("WebAuthn.enable", { enableUI: false });
  const { authenticatorId } = await cdp.send("WebAuthn.addVirtualAuthenticator", {
    options: { protocol: "ctap2", transport: "internal", hasResidentKey: true, hasUserVerification: true, isUserVerified: true, hasPrf: true, automaticPresenceSimulation: true },
  });
  if (credential) await cdp.send("WebAuthn.addCredential", { authenticatorId, credential });
  return async () => (await cdp.send("WebAuthn.getCredentials", { authenticatorId })).credentials;
}
const walletAddress = (page) => page.evaluate(() => JSON.parse(localStorage.getItem("ewallet.v1") || "{}").address || null);

(async () => {
  const browser = await pw.chromium.launch(process.env.CHROME ? { executablePath: process.env.CHROME } : {});
  const ctx = await browser.newContext({ locale: "ja-JP", viewport: { width: 1000, height: 860 } });
  try {
    // ── A: a buyer with no wallet app and no JPYC: passkey wallet, sign ahead, paid when JPYC arrives
    const shop = await ctx.newPage();
    watch(shop, "shop");
    await shop.goto(SHOP + "/?lang=ja&app=0");
    await shop.click("button:has-text('購入') >> nth=0");
    await shop.waitForSelector("[data-action=passkey]");
    await shot(shop, "a0-shop-buttons");
    const [popup] = await Promise.all([ctx.waitForEvent("page"), shop.click("[data-action=passkey]")]);
    watch(popup, "popup");
    const creds = await passkeys(popup);
    await popup.waitForSelector("button:has-text('財布を作成')");
    await shot(popup, "a1-wallet-create");
    await popup.click("button:has-text('財布を作成')");
    await shop.waitForSelector("[data-action=reserve]", { timeout: 20000 });
    const credential = (await creds())[0];
    const address = await walletAddress(popup);
    log("A wallet created:", address, "credential:", !!credential);
    await shot(shop, "a2-shop-short");
    await shop.click("[data-action=reserve]");
    await popup.waitForSelector("button:has-text('承認')");
    await shot(popup, "a3-wallet-approve");
    log("A approval screen:", (await popup.textContent("main")).replace(/\s+/g, " ").slice(0, 400));
    await popup.click("button:has-text('承認')");
    await shop.waitForSelector("text=署名を受け取りました", { timeout: 20000 });
    log("A reserved");
    await shop.click("#fund");
    await shop.waitForSelector("text=支払い済み", { timeout: 30000 });
    await shot(shop, "a4-shop-paid");
    log("A paid after the JPYC arrived");

    // ── B: a buyer whose wallet has JPYC pays at once in the popup. (A virtual passkey copied into another window
    //    loses its PRF secret, so this window uses the wallet kept on this device; signing in with a passkey after a
    //    reload is checked in C, in one tab.)
    const ctxB = await browser.newContext({ locale: "ja-JP", viewport: { width: 1000, height: 860 } });
    const shopB = await ctxB.newPage();
    watch(shopB, "shopB");
    await shopB.goto(SHOP + "/?lang=ja&app=0");
    await shopB.click("button:has-text('購入') >> nth=1");
    await shopB.waitForSelector("[data-action=passkey]");
    const [popupB] = await Promise.all([ctxB.waitForEvent("page"), shopB.click("[data-action=passkey]")]);
    watch(popupB, "popupB");
    await popupB.click("summary:has-text('パスキーが使えない時')");
    await popupB.click("button:has-text('この端末だけの財布を作成')");
    await shopB.waitForSelector("[data-action=reserve]", { timeout: 20000 });
    const addressB = await walletAddress(popupB);
    await fetch(new URL("faucet", WALLET).href, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ address: addressB }) });
    await shopB.click("[data-action=passkey]");
    await popupB.waitForSelector("button:has-text('承認')", { timeout: 20000 });
    await shot(popupB, "b1-wallet-approve-funded");
    await popupB.click("button:has-text('承認')");
    await shopB.waitForSelector("text=支払い済み", { timeout: 30000 });
    await shot(shopB, "b2-shop-paid");
    log("B paid at once from", addressB);
    await ctxB.close();

    // ── C: the wallet on its own: a new passkey wallet, test JPYC, a gift link to someone with no passkey, a pay link back, a send
    const ctxA = await browser.newContext({ locale: "ja-JP", viewport: { width: 480, height: 900 } });
    const alice = await ctxA.newPage();
    watch(alice, "alice");
    await passkeys(alice); // one tab, one virtual passkey: signing in again after each reload uses the passkey's PRF
    await alice.goto(WALLET + "?lang=ja");
    await shot(alice, "c0-wallet-start");
    await alice.click("button:has-text('財布を作成')");
    await alice.waitForSelector(".balance:has-text('JPYC')", { timeout: 20000 });
    await alice.click("button:has-text('テスト用の JPYC')");
    await alice.waitForFunction(() => /,/.test(document.querySelector(".balance").textContent), null, { timeout: 20000 });
    await alice.waitForSelector("button:has-text('CSV で保存')", { timeout: 20000 });
    await shot(alice, "c1-wallet-home");
    await alice.click("button.tile:has-text('リンクで渡す')");
    await alice.fill("input", "500");
    await alice.click("button:has-text('リンクを作成')");
    const gift = (await (await alice.waitForSelector("code.full", { timeout: 20000 })).textContent()).trim();
    await shot(alice, "c2-gift-link");
    log("C gift link:", gift.replace(/#claim=.*/, "#claim=…"));

    const ctx2 = await browser.newContext({ locale: "ja-JP", viewport: { width: 480, height: 860 } });
    const bob = await ctx2.newPage();
    watch(bob, "bob");
    await bob.goto(gift);
    await bob.waitForSelector("text=受け取れる額");
    await shot(bob, "c3-claim");
    await bob.click("summary:has-text('パスキーが使えない時')");
    await bob.click("button:has-text('この端末だけの財布を作成')");
    await bob.click("button.primary:has-text('受け取り')");
    await bob.waitForSelector("text=受け取りました", { timeout: 20000 });
    const bobAddress = await walletAddress(bob);
    await bob.goto("about:blank");
    await bob.goto(WALLET + "?lang=ja");
    await bob.waitForSelector(".balance:has-text('JPYC')");
    log("C bob balance after claim:", await bob.textContent(".balance"));
    await bob.click("button.tile:has-text('受け取り')");
    await bob.fill("input[aria-label='金額']", "300");
    await bob.fill("input[aria-label^='メモ']", "イラストの依頼");
    await bob.click("button:has-text('リンクを作成')");
    const payLink = (await (await bob.waitForSelector("code.full:has-text('#pay')", { timeout: 20000 })).textContent()).trim();
    log("C pay link:", payLink);
    await alice.goto("about:blank");
    await alice.goto(payLink);
    await alice.click("button:has-text('パスキーでログイン')");
    await alice.waitForSelector("button.primary:has-text('支払い')");
    await shot(alice, "c4-pay-link");
    await alice.click("button.primary:has-text('支払い')");
    await alice.waitForSelector("text=支払いました", { timeout: 20000 });
    log("C pay link paid");
    await alice.goto("about:blank");
    await alice.goto(WALLET + "?lang=ja");
    await alice.click("button:has-text('パスキーでログイン')");
    await alice.click("button.tile:has-text('送金')");
    await alice.fill("input[aria-label='宛先']", bobAddress);
    await alice.fill("input[aria-label='金額']", "100");
    await alice.click("button.primary:has-text('送金')");
    await alice.waitForSelector("p.ok", { timeout: 20000 });
    log("C sent 100 to bob");
    await bob.goto("about:blank");
    await bob.goto(WALLET + "?lang=ja");
    await bob.waitForSelector("section:has(h2:has-text('履歴')) li", { timeout: 20000 });
    log("C bob balance:", await bob.textContent(".balance"), "history:", (await bob.textContent("section:has(h2:has-text('履歴'))")).replace(/\s+/g, " ").slice(0, 300));
    await shot(bob, "c5-bob-home");
    await alice.goto("about:blank");
    await alice.goto(WALLET + "?lang=ja");
    await alice.click("button:has-text('パスキーでログイン')");
    await alice.waitForSelector("section h2:has-text('渡したリンク')", { timeout: 20000 });
    await alice.waitForSelector("section:has(h2:has-text('履歴')) li", { timeout: 20000 });
    await shot(alice, "c6-alice-home");
    log("C alice home:", (await alice.textContent("main")).replace(/\s+/g, " ").slice(0, 600));

    // ── D: the shop owner's dashboard: two months of sales, a payment link made there and paid by a passkey wallet
    const st = await (await fetch(SHOP + "/api/state")).json();
    const dash = await ctxA.newPage();
    watch(dash, "dashboard");
    await dash.goto(SHOP + st.dashboardUrl.replace("#", "?lang=ja#"));
    await dash.waitForSelector(".chart svg .bar");
    await shot(dash, "d1-dashboard-home");
    log("D dashboard home:", (await dash.textContent("main")).replace(/\s+/g, " ").slice(0, 300));
    await dash.click("nav button:text-is('支払いリンク')");
    await dash.fill(".form input >> nth=0", "500");
    await dash.fill(".form input >> nth=1", "テストの依頼");
    await dash.click(".form button[type=submit]");
    await dash.waitForSelector(".made");
    const linkUrl = await dash.getAttribute(".trow.lnk:has-text('テストの依頼') a", "href");
    log("D link:", linkUrl);
    await alice.goto("about:blank");
    await alice.goto(linkUrl);
    await alice.click("button:has-text('パスキーでログイン')");
    await alice.click("button.primary:has-text('支払い')");
    await alice.waitForSelector("text=支払いました", { timeout: 20000 });
    log("D link paid by alice");
    // the dashboard sees it by itself (it looks every 10 seconds)
    await dash.waitForSelector(".trow.lnk:has-text('テストの依頼'):has-text('1 回')", { timeout: 25000 });
    await dash.click("nav button:text-is('支払い')");
    await dash.click(".trow:has-text('テストの依頼')");
    await dash.waitForSelector(".drawer");
    await shot(dash, "d2-dashboard-detail");
    log("D detail:", (await dash.textContent(".drawer")).replace(/\s+/g, " ").slice(0, 400));
    await dash.keyboard.press("Escape");
    // the shop's own server heard of it too: the demo's webhook endpoint got payment.paid, signed
    let heard = null;
    for (let i = 0; i < 40 && !heard; i++) {
      const s2 = await (await fetch(SHOP + "/api/state")).json();
      heard = s2.webhooks.find((w) => w.type === "payment.paid" && w.amount === "500");
      if (!heard) await new Promise((ok) => setTimeout(ok, 500));
    }
    if (!heard) throw new Error("no payment.paid webhook for the link payment");
    log("D webhook:", JSON.stringify(heard));
    // the API page: where the API is, examples, and a test delivery
    await dash.click("nav button:text-is('API')");
    await dash.click("button:text-is('テスト送信')");
    await dash.waitForSelector(".results li:has-text('届きました')");
    await shot(dash, "d4-dashboard-api");
    await dash.click("nav button:text-is('顧客')");
    await dash.waitForSelector(".trow.cust >> nth=1");
    await dash.setViewportSize({ width: 390, height: 844 });
    await dash.click("nav button:text-is('ホーム')");
    await dash.waitForSelector(".chart svg .bar");
    await shot(dash, "d3-dashboard-phone");
    const state = await (await fetch(SHOP + "/api/state")).json();
    log("balances:", JSON.stringify(state.balances), "sales:", state.sales.length);
    await ctx2.close();
    await ctxA.close();
  } catch (e) {
    log("FAILED:", e.message);
    process.exitCode = 1;
    for (const [i, pg] of browser.contexts().flatMap((c) => c.pages()).entries()) {
      try {
        await pg.screenshot({ path: path.join(out, `fail-${i}.png`) });
        log(`fail-${i}:`, pg.url(), (await pg.textContent("body")).replace(/\s+/g, " ").slice(0, 300));
      } catch (x) {}
    }
  } finally {
    log("errors:", errors.length ? "\n  " + errors.join("\n  ") : "none");
    await browser.close();
  }
})();
