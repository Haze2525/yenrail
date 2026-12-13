// Browser check of the hosted console (server/hosted.cjs) against the running shop demo (npm run demo:shop), with
// virtual passkeys (Chrome DevTools WebAuthn). Not part of `npm test`: it needs Playwright and a Chromium.
//   PLAYWRIGHT=<playwright module path> CHROME=<chrome.exe> node scripts/e2e-console.cjs <outDir>
// An owner signs up and makes an organization, invites a member by link, the member joins; the demo's clock moves
// past the trial and the grace days, so the member is shut out while the owner is not; the owner pays for the plan with
// the passkey wallet, and the member is back. Writes each step to <outDir>/e2e-console.log as it goes, and screenshots.
const fs = require("node:fs");
const path = require("node:path");
const pw = require(process.env.PLAYWRIGHT || "playwright");

const CONSOLE = process.env.CONSOLE_URL || "http://localhost:4176";
const WALLET = process.env.WALLET_URL || "http://localhost:4175/";
const out = path.resolve(process.argv[2] || ".");
fs.mkdirSync(out, { recursive: true });
const logFile = path.join(out, "e2e-console.log");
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
const text = async (page, sel) => ((await page.textContent(sel)) || "").replace(/\s+/g, " ").trim();

async function passkeys(page) {
  const cdp = await page.context().newCDPSession(page);
  await cdp.send("WebAuthn.enable", { enableUI: false });
  const { authenticatorId } = await cdp.send("WebAuthn.addVirtualAuthenticator", {
    options: { protocol: "ctap2", transport: "internal", hasResidentKey: true, hasUserVerification: true, isUserVerified: true, hasPrf: true, automaticPresenceSimulation: true },
  });
  return async () => (await cdp.send("WebAuthn.getCredentials", { authenticatorId })).credentials;
}
const nav = (page, label) => page.click(`.nav button:has-text('${label}')`);

(async () => {
  const browser = await pw.chromium.launch(process.env.CHROME ? { executablePath: process.env.CHROME } : {});
  const ctx = await browser.newContext({ locale: "ja-JP", viewport: { width: 1180, height: 860 } });
  const ctxM = await browser.newContext({ locale: "ja-JP", viewport: { width: 1180, height: 860 } });
  try {
    // ── the owner signs up and makes an organization
    const owner = await ctx.newPage();
    watch(owner, "owner");
    await passkeys(owner);
    await owner.goto(CONSOLE + "/?lang=ja");
    await owner.waitForSelector("text=新規登録");
    await shot(owner, "e0-signin");
    await owner.fill("input[autocomplete=name]", "Aoi");
    await owner.click("button:has-text('新規登録')");
    await owner.waitForSelector("text=お店を始める");
    await owner.fill("label:has-text('お店の名前') input", "Voice studio");
    await owner.fill("label:has-text('受け取るウォレット') input", "0x8ba1f109551bD432803012645Ac136ddd64DBA72");
    await owner.check("input[value=org]");
    await shot(owner, "e1-start");
    await owner.click("button:has-text('作成')");
    await owner.waitForSelector(".nav button:has-text('メンバー')");
    log("E owner signed up; organization made:", await text(owner, ".brand"));
    await shot(owner, "e2-home");

    // ── a key, shown once
    await nav(owner, "設定");
    await owner.fill("label:has-text('名前（何に使うか）') input", "売上の表");
    await owner.selectOption("label:has-text('種類') select", "read");
    await owner.click("section:has-text('API の鍵') button:has-text('作成')");
    await owner.waitForSelector(".made.secret .mono");
    log("E key made:", (await text(owner, ".made.secret .mono")).slice(0, 12) + "…");
    await shot(owner, "e3-settings");

    // ── an invitation link
    await nav(owner, "メンバー");
    await owner.click("button:has-text('招待リンクを作成')");
    await owner.waitForSelector(".made.secret .mono");
    const invite = await text(owner, ".made.secret .mono");
    log("E invite:", invite.replace(/#invite=.*/, "#invite=…"));
    await shot(owner, "e4-members-invite");

    // ── the member opens it in another browser, signs up and joins
    const member = await ctxM.newPage();
    watch(member, "member");
    await passkeys(member);
    await member.goto(invite);
    await member.waitForSelector("text=招待を受けるには");
    await member.fill("input[autocomplete=name]", "Ren");
    await member.click("button:has-text('新規登録')");
    await member.waitForSelector("text=への招待");
    await shot(member, "e5-invite");
    log("E member sees:", await text(member, ".console-card"));
    await member.click("button:has-text('参加')");
    await member.waitForSelector(".nav button:has-text('メンバー')");
    log("E member joined; pages:", (await member.$$eval(".nav button", (b) => b.map((x) => x.textContent))).join(" / "));
    await owner.reload();
    await nav(owner, "メンバー");
    await owner.waitForSelector("text=Ren");
    await shot(owner, "e6-members");

    // ── the demo's clock moves past the trial (14 days) and the grace days (7)
    const moved = await owner.request.post(CONSOLE + "/demo/time", { headers: { "x-yenrail-console": "1" }, data: { days: 22 } });
    log("E clock moved:", JSON.stringify(await moved.json()));
    await member.reload();
    await member.waitForSelector("text=のプランが切れています");
    log("E member shut out:", await text(member, ".console-card"));
    await shot(member, "e7-member-lapsed");
    await owner.reload();
    await owner.waitForSelector(".banner");
    log("E owner banner:", await text(owner, ".banners"));
    await shot(owner, "e8-owner-lapsed");

    // ── the owner pays for two seats, 30 days, with the passkey wallet (signed ahead; the demo faucet brings JPYC)
    await nav(owner, "プラン");
    await owner.fill("label:has-text('席の数') input", "2");
    await owner.click("button:has-text('見積もり')");
    await owner.waitForSelector("text=お支払い");
    log("E quote:", await text(owner, ".view .card:nth-of-type(2)"));
    await shot(owner, "e9-plan-quote");
    await owner.click("button:has-text('支払う')");
    await owner.waitForSelector("[data-action=passkey]");
    const [popup] = await Promise.all([ctx.waitForEvent("page"), owner.click("[data-action=passkey]")]);
    watch(popup, "popup");
    await passkeys(popup);
    await popup.waitForSelector("button:has-text('財布を作成')");
    await popup.click("button:has-text('財布を作成')");
    await owner.waitForSelector("[data-action=reserve]", { timeout: 20000 });
    const wallet = await popup.evaluate(() => JSON.parse(localStorage.getItem("ewallet.v1") || "{}").address || null);
    log("E wallet:", wallet);
    await owner.click("[data-action=reserve]");
    await popup.waitForSelector("button:has-text('承認')");
    log("E wallet shows:", (await text(popup, "main")).slice(0, 300));
    await shot(popup, "e10-wallet-approve");
    await popup.click("button:has-text('承認')");
    await owner.waitForSelector("text=署名を受け取りました", { timeout: 20000 });
    const funded = await owner.request.post(WALLET + "faucet", { data: { address: wallet } });
    log("E faucet:", funded.status());
    await owner.waitForSelector("text=支払いを受け取りました", { timeout: 30000 });
    log("E plan paid:", await text(owner, ".view .card:nth-of-type(1)"));
    await shot(owner, "e11-plan-paid");
    const after = await owner.request.get(CONSOLE + "/demo/time");
    log("E operator's wallet:", JSON.stringify(await after.json()));

    // ── the member is back; the audit log tells the story
    await member.goto(CONSOLE + "/?lang=ja");
    await member.waitForSelector(".nav button:has-text('メンバー')");
    log("E member back in");
    await nav(owner, "操作の記録");
    await owner.waitForSelector("text=プランの支払い");
    log("E audit:", (await owner.$$eval(".rows li b", (b) => b.map((x) => x.textContent))).join(" | "));
    await shot(owner, "e12-audit");

    // ── on a phone
    await owner.setViewportSize({ width: 390, height: 844 });
    await owner.goto(CONSOLE + "/?lang=ja&view=members");
    await owner.waitForSelector("text=招待リンクを作成");
    await owner.waitForTimeout(300);
    await shot(owner, "e13-phone-members");
    await nav(owner, "プラン");
    await owner.waitForTimeout(300);
    await shot(owner, "e14-phone-plan");
    // ── a personal shop, in the dark: no members, no plan
    const ctxP = await browser.newContext({ locale: "ja-JP", viewport: { width: 1180, height: 860 }, colorScheme: "dark" });
    const solo = await ctxP.newPage();
    watch(solo, "solo");
    await passkeys(solo);
    await solo.goto(CONSOLE + "/?lang=ja");
    await solo.fill("input[autocomplete=name]", "Mio");
    await solo.click("button:has-text('新規登録')");
    await solo.waitForSelector("text=お店を始める");
    await solo.fill("label:has-text('お店の名前') input", "Mio's shop");
    await solo.fill("label:has-text('受け取るウォレット') input", "0x1CBd3b2770909D4e10f157cABC84C7264073C9Ec");
    await solo.click("button:has-text('作成')");
    await solo.waitForSelector(".nav button:has-text('あなた')");
    log("F personal pages:", (await solo.$$eval(".nav button", (b) => b.map((x) => x.textContent))).join(" / "));
    await nav(solo, "設定");
    await solo.fill("label:has-text('送り先') input", "http://127.0.0.1:4174/demo/webhook");
    await solo.click("section:has-text('Webhook') button:has-text('追加')");
    await solo.waitForSelector(".made.secret .mono");
    log("F webhook added:", (await text(solo, ".made.secret .mono")).slice(0, 10) + "…");
    await shot(solo, "f1-personal-settings-dark");
    await nav(solo, "あなた");
    await solo.waitForSelector("text=パスキーを追加");
    await shot(solo, "f2-you-dark");
    await ctxP.close();

    // the first look at /auth/me, before signing in, is a 401 on purpose (the API says who is signed in)
    const real = errors.filter((e) => !/status of 401/.test(e));
    log("E done. errors:", real.length ? real.join(" || ") : "none", `(401 before sign-in: ${errors.length - real.length})`);
    if (real.length) process.exitCode = 1;
  } catch (e) {
    log("FAILED:", (e && e.stack) || e);
    let i = 0;
    for (const c of [ctx, ctxM]) for (const pg of c.pages()) await pg.screenshot({ path: path.join(out, `fail-${i++}.png`) }).catch(() => {});
    log("errors:", errors.join(" || ") || "none");
    process.exitCode = 1;
  } finally {
    await browser.close();
  }
})();
