// The shop's API (server/shop-api.cjs, served by server/checkout.cjs at /v1/*) and the dashboard page that uses it.
const { expect } = require("chai");
const { ethers, network } = require("hardhat");
const http = require("node:http");
const Yenrail = require("../sdk/yenrail.js");
const { createCheckout, verifyWebhook } = require("../server/checkout.cjs");
const { createPayRelay } = require("../server/pay-relay.cjs");
const S = require("../server/shop-api.cjs");
const W = require("../wallet/core.js");
const { yen } = require("./helpers.cjs");

const fails = (fn) => {
  try {
    fn();
  } catch (e) {
    return e.code;
  }
  return null;
};
const sleep = (ms) => new Promise((ok) => setTimeout(ok, ms));
async function until(check, ms = 5000) {
  const t0 = Date.now();
  while (!check()) {
    if (Date.now() - t0 > ms) throw new Error("timed out");
    await sleep(20);
  }
}

describe("Shop API: pure functions", () => {
  const shop = { decimals: 18, symbol: "JPYC", explorer: "https://scan.example/tx/" };
  const A = "0x00000000000000000000000000000000000000aA";
  const B = "0x00000000000000000000000000000000000000bB";
  const C = "0x00000000000000000000000000000000000000cC";
  const T = (s) => Date.parse(s);
  const row = (o) => Object.assign({ status: "paid", source: "invoice", amount: yen(100), fee: yen(1), payer: A, orderId: null, memo: "", invoiceId: null, link: null, createdAt: null, reservedAt: null, paidAt: null, expiresAt: null, txHash: null, blockNumber: null, logIndex: null, ref: null }, o);
  // newest first, as checkout gives them
  const rows = [
    row({ id: "r5", status: "reserved", amount: yen(700), payer: C, createdAt: T("2026-12-11T06:00:00Z"), reservedAt: T("2026-12-11T06:30:00Z") }),
    row({ id: "p3", amount: yen(300), payer: A, paidAt: T("2026-12-11T05:00:00Z"), memo: "Loop BGM", orderId: "order-3", txHash: "0x" + "3".repeat(64) }),
    row({ id: "p2", source: "link", amount: yen(500), payer: B, paidAt: T("2026-12-10T16:00:00Z"), link: { id: "lnk_1", memo: "Voice line", createdAt: T("2026-12-01T00:00:00Z") } }),
    row({ id: "p1", amount: yen(1000), payer: A, paidAt: T("2026-12-10T01:00:00Z"), memo: "=HYPERLINK(\"x\")" }),
    row({ id: "o1", status: "open", amount: yen(800), payer: null, createdAt: T("2026-12-05T00:00:00Z"), expiresAt: T("2026-12-20T00:00:00Z") }),
    row({ id: "p4", source: "other", amount: yen(200), payer: C, paidAt: T("2026-12-01T00:00:00Z") }),
    row({ id: "e1", status: "expired", amount: yen(300), payer: null, createdAt: T("2026-11-25T00:00:00Z"), expiresAt: T("2026-11-26T00:00:00Z") }),
    row({ id: "p6", amount: yen(100), payer: B, paidAt: T("2026-11-20T00:00:00Z") }),
  ];

  it("cuts days, weeks and months by the seller's wall clock, across clock changes", () => {
    const iso = (t) => new Date(t).toISOString();
    expect(iso(S.bucketStart("Asia/Tokyo", T("2026-12-12T20:00:00Z"), "day"))).to.equal("2026-12-12T15:00:00.000Z"); // 13 Dec 00:00 in Tokyo
    // New York: 8 March 2026 has 23 hours, 1 November 25
    const mar = S.bucketStart("America/New_York", T("2026-03-08T12:00:00Z"), "day");
    expect(iso(mar)).to.equal("2026-03-08T05:00:00.000Z");
    expect((S.bucketEnd("America/New_York", mar, "day") - mar) / 3600000).to.equal(23);
    const nov = S.bucketStart("America/New_York", T("2026-11-01T12:00:00Z"), "day");
    expect((S.bucketEnd("America/New_York", nov, "day") - nov) / 3600000).to.equal(25);
    // 12 December 2026 is a Saturday: its week starts on Monday the 7th
    expect(iso(S.bucketStart("Asia/Tokyo", T("2026-12-12T03:00:00Z"), "week"))).to.equal("2026-12-06T15:00:00.000Z");
    const dec = S.bucketStart("Asia/Tokyo", T("2026-12-12T03:00:00Z"), "month");
    expect([iso(dec), iso(S.bucketEnd("Asia/Tokyo", dec, "month"))]).to.deep.equal(["2026-11-30T15:00:00.000Z", "2026-12-31T15:00:00.000Z"]);
    // an hour in a zone half an hour off UTC
    expect(iso(S.bucketStart("Asia/Kolkata", T("2026-12-12T10:47:00Z"), "hour"))).to.equal("2026-12-12T10:30:00.000Z");
    expect(fails(() => S.summary(rows, { tz: "Mars/Olympus" }, shop))).to.equal("bad_request");
  });

  it("summary: totals of paid payments in a window, new customers, and buckets in the seller's time zone", () => {
    const from = "2026-12-09T15:00:00Z"; // 10 Dec 00:00 in Tokyo
    const to = "2026-12-11T15:00:00Z";
    const s = S.summary(rows, { from, to, by: "day", tz: "Asia/Tokyo" }, shop);
    expect(s).to.include({ object: "summary", gross: "1800", fee: "3", net: "1797", count: 3, average: "600", customers: 2, newCustomers: 1, by: "day", tz: "Asia/Tokyo", currency: "JPYC" });
    expect(s.series).to.deep.equal([
      { start: "2026-12-09T15:00:00.000Z", end: "2026-12-10T15:00:00.000Z", gross: "1000", count: 1 },
      { start: "2026-12-10T15:00:00.000Z", end: "2026-12-11T15:00:00.000Z", gross: "800", count: 2 },
    ]);
    // the same window cut by UTC days
    const u = S.summary(rows, { from, to, by: "day" }, shop);
    expect(u.series.map((b) => [b.start.slice(0, 10), b.gross])).to.deep.equal([["2026-12-09", "0"], ["2026-12-10", "1500"], ["2026-12-11", "300"]]);
    // all time starts on the day of the first payment; auto picks the bucket from the span
    const all = S.summary(rows, { to: "2026-12-12T00:00:00Z", by: "auto", tz: "Asia/Tokyo" }, shop);
    expect(all).to.include({ from: "2026-11-19T15:00:00.000Z", by: "day", gross: "2100", count: 5, customers: 3, newCustomers: 3 });
    expect(S.summary(rows, { from, to, by: "auto" }, shop).by).to.equal("hour");
    expect(S.summary(rows, { from: "2026-12-11T00:00:00Z", to: "2026-12-11T00:00:00Z" }, shop)).to.include({ gross: "0", count: 0, average: "0" });
    expect(fails(() => S.summary(rows, { from: "2026-01-01", to: "2026-03-01", by: "hour" }, shop))).to.equal("bad_request"); // over 1000 buckets
    expect(fails(() => S.summary(rows, { from: "2026-12-02", to: "2026-12-01" }, shop))).to.equal("bad_request");
    expect(fails(() => S.summary(rows, { by: "year" }, shop))).to.equal("bad_request");
    // times as unix seconds and milliseconds read the same
    const secs = S.summary(rows, { from: String(T(from) / 1000), to: String(T(to)) }, shop);
    expect(secs.gross).to.equal("1800");
  });

  it("payments: filters, counts for tabs, pages, and the payment as the API gives it", () => {
    const all = S.listPayments(rows, {}, shop);
    expect(all.counts).to.deep.equal({ all: 8, paid: 5, reserved: 1, open: 1, expired: 1, cancelled: 0 });
    expect(all.data.map((p) => p.id)).to.deep.equal(rows.map((r) => r.id));
    const p3 = all.data[1];
    expect(p3).to.deep.equal({
      object: "payment", id: "p3", status: "paid", source: "invoice", amount: "300", fee: "1", net: "299", refunded: "0", currency: "JPYC",
      orderId: "order-3", memo: "Loop BGM", metadata: null, invoiceId: null, link: null, payer: A,
      createdAt: null, reservedAt: null, paidAt: "2026-12-11T05:00:00.000Z", expiresAt: null,
      txHash: "0x" + "3".repeat(64), blockNumber: null, ref: null, explorerUrl: "https://scan.example/tx/0x" + "3".repeat(64),
    });
    expect(all.data[2].link).to.deep.equal({ id: "lnk_1", memo: "Voice line", createdAt: "2026-12-01T00:00:00.000Z" });
    const paid = S.listPayments(rows, { status: "paid,reserved" }, shop);
    expect(paid.data.map((p) => p.id)).to.deep.equal(["r5", "p3", "p2", "p1", "p4", "p6"]);
    expect(paid.counts.all).to.equal(8); // tabs count across statuses
    expect(S.listPayments(rows, { q: "loop bgm" }, shop).data.map((p) => p.id)).to.deep.equal(["p3"]);
    expect(S.listPayments(rows, { q: "voice" }, shop).data.map((p) => p.id)).to.deep.equal(["p2"]); // the link's description
    expect(S.listPayments(rows, { payer: B.toLowerCase() }, shop).data.map((p) => p.id)).to.deep.equal(["p2", "p6"]);
    expect(S.listPayments(rows, { source: "link,other" }, shop).data.map((p) => p.id)).to.deep.equal(["p2", "p4"]);
    expect(S.listPayments(rows, { from: "2026-12-10", to: "2026-12-11" }, shop).data.map((p) => p.id)).to.deep.equal(["p2", "p1"]);
    // pages
    const one = S.listPayments(rows, { limit: "3" }, shop);
    expect([one.data.map((p) => p.id), one.hasMore, one.next, one.total]).to.deep.equal([["r5", "p3", "p2"], true, "p2", 8]);
    const two = S.listPayments(rows, { limit: "3", startingAfter: one.next }, shop);
    expect(two.data.map((p) => p.id)).to.deep.equal(["p1", "o1", "p4"]);
    const three = S.listPayments(rows, { limit: "3", startingAfter: two.next }, shop);
    expect([three.data.map((p) => p.id), three.hasMore, three.next]).to.deep.equal([["e1", "p6"], false, null]);
    expect(fails(() => S.listPayments(rows, { startingAfter: "nope" }, shop))).to.equal("bad_cursor");
    for (const limit of ["0", "101", "2.5", "x"]) expect(fails(() => S.listPayments(rows, { limit }, shop))).to.equal("bad_request");
    expect(fails(() => S.listPayments(rows, { status: "refunded" }, shop))).to.equal("bad_request");
  });

  it("customers: what each payer paid in the window, with first and last payments over all time", () => {
    const c = S.customers(rows, { from: "2026-12-09T15:00:00Z" }, shop);
    expect(c.data.map((x) => [x.payer, x.total, x.count, x.new])).to.deep.equal([[A, "1300", 2, true], [B, "500", 1, false]]);
    expect(c.data[1]).to.include({ firstPaidAt: "2026-11-20T00:00:00.000Z", lastPaidAt: "2026-12-10T16:00:00.000Z" });
    const all = S.customers(rows, {}, shop);
    expect(all.data.map((x) => x.payer)).to.deep.equal([A, B, C]);
    expect(S.customers(rows, { sort: "last" }, shop).data.map((x) => x.payer)).to.deep.equal([A, B, C]);
    expect(S.customers(rows, { sort: "first" }, shop).data.map((x) => x.payer)).to.deep.equal([A, C, B]);
    expect(S.customers(rows, { limit: "1", startingAfter: A }, shop).data.map((x) => x.payer)).to.deep.equal([B]);
  });

  it("CSV: a BOM for Excel, headers in the seller's language, dates in their time zone, and no formulas", () => {
    const csv = S.paymentsCsv(rows, { lang: "ja", tz: "Asia/Tokyo", status: "paid" }, shop);
    expect(csv.charCodeAt(0)).to.equal(0xfeff);
    const lines = csv.slice(1).trim().split("\r\n");
    expect(lines[0].split(",").slice(0, 4)).to.deep.equal(["日時", "状態", "金額", "手数料"]);
    expect(lines).to.have.length(6);
    const p1 = lines.find((l) => l.endsWith(",p1"));
    expect(p1.startsWith("2026-12-10 10:00:00,支払い済み,1000,1,999,JPYC,")).to.equal(true);
    expect(p1).to.include(`"'=HYPERLINK(""x"")"`);
    expect(S.paymentsCsv(rows, {}, shop).split("\r\n")[0]).to.equal("﻿Date,Status,Amount,Fee,Net,Currency,Description,Order,Invoice ID,Payment link,Payer,Transaction,Block,Source,ID");
  });

  it("webhook signatures: made with the endpoint's secret, checked against the raw body, and only for five minutes", () => {
    const secret = "whsec-test-0123456789abcdef";
    const body = JSON.stringify({ id: "evt_1", type: "payment.paid" });
    const sig = S.signWebhook(body, secret);
    expect(verifyWebhook(body, sig, secret)).to.equal(true);
    expect(verifyWebhook(Buffer.from(body), sig, secret)).to.equal(true);
    expect(verifyWebhook(body.replace("paid", "PAID"), sig, secret)).to.equal(false);
    expect(verifyWebhook(body, sig, secret + "x")).to.equal(false);
    expect(verifyWebhook(body, S.signWebhook(body, secret, Math.floor(Date.now() / 1000) - 600), secret)).to.equal(false);
    for (const bad of ["", "t=1", "v1=00", "t=x,v1=zz", null]) expect(verifyWebhook(body, bad, secret)).to.equal(false);
    expect(S.eventId("payment.paid", "inv_1")).to.equal(S.eventId("payment.paid", "inv_1")); // a redelivery has the same id
    expect(S.eventId("payment.paid", "inv_1")).to.not.equal(S.eventId("payment.reserved", "inv_1"));
  });
});

describe("Shop API: on a chain", () => {
  let token, splitter, buyer, shop, gas, project, poor, relaySigner, relay;
  const KEY = "api-key-for-tests-0123456789";
  const READ = "read-key-for-tests-0123456789";
  const WALLET = "https://wallet.example/";
  const shopCheckout = (extra = {}) =>
    createCheckout(Object.assign({
      token: token.target, tokenName: "JPY Coin", tokenVersion: "1", decimals: 18, chainId: 31337, symbol: "JPYC",
      payee: shop.address, provider: ethers.provider, gasWallet: gas, splitter: splitter.target, fee: "1", feeRecipient: project.address,
      apiKey: KEY, walletUrl: WALLET, shopName: "Test shop", fromBlock: 0,
      relays: [relaySigner.address], // the shop's relay for payment links: its 1 JPYC is a fee, not a shortfall
    }, extra));
  const sdk = (signer) => Yenrail({ token: token.target, tokenName: "JPY Coin", tokenVersion: "1", decimals: 18, chainId: 31337, provider: network.provider, account: signer.address, pollMs: 5 });
  const signSplitFor = (checkout, inv, signer = buyer, over = {}) => {
    const v = checkout.publicView(inv);
    return sdk(signer).signSplit(Object.assign({ splitter: v.splitter, orderId: inv.id, payee: v.payee, amount: v.amount, fee: v.fee, feeRecipient: v.feeRecipient }, over));
  };
  const body = (inv, d) => ({ invoiceId: inv.id, payer: d.payer, validBefore: d.validBefore, sig: d.sig });
  const now = async () => (await ethers.provider.getBlock("latest")).timestamp;
  // what the passkey wallet does for a payment link or a send: sign a PaySplitter payment and hand it to a relay
  async function relayPay(signer, total, ref) {
    const vb = (await now()) + 600;
    const typed = W.splitTyped({ token: { address: token.target, name: "JPY Coin", version: "1", decimals: 18 }, chainId: 31337, payer: signer.address, splitter: splitter.target, payee: shop.address, total, ref, fee: yen(1), feeRecipient: relaySigner.address, validBefore: vb });
    const sig = await W.sign(signer, typed);
    return relay.pay({ token: token.target, payer: signer.address, payee: shop.address, amount: total.toString(), ref, fee: yen(1).toString(), feeRecipient: relaySigner.address, validAfter: "0", validBefore: String(vb), sig });
  }
  async function serve(checkout) {
    const server = http.createServer((req, res) => {
      req.url = req.url.replace(/^\/pay/, "");
      checkout.handler(req, res);
    });
    await new Promise((ok) => server.listen(0, "127.0.0.1", ok));
    return { base: `http://127.0.0.1:${server.address().port}/pay`, close: () => server.close() };
  }
  const mapStore = () => {
    const m = new Map();
    return { get: (id) => m.get(id) || null, set: (id, v) => void m.set(id, v), list: () => [...m.values()] };
  };

  beforeEach(async () => {
    let rest;
    [buyer, shop, gas, project, relaySigner, ...rest] = await ethers.getSigners();
    poor = rest[0];
    token = await (await ethers.getContractFactory("MockToken")).deploy();
    splitter = await (await ethers.getContractFactory("PaySplitter")).deploy();
    await token.mint(buyer.address, yen(100000));
    relay = createPayRelay({ signer: relaySigner, splitter: splitter.target, token: token.target, symbol: "JPYC", decimals: 18, minFee: "1" });
  });

  it("every payment: paid (from the chain), signed ahead, open, expired, payment links and payments made elsewhere", async () => {
    const checkout = shopCheckout();
    const paid = await checkout.createInvoice({ amount: "1200", orderId: "order-1", memo: "Voice pack" });
    await checkout.submit(body(paid, await signSplitFor(checkout, paid)));
    const open = await checkout.createInvoice({ amount: "800", orderId: "order-2" });
    const expired = await checkout.createInvoice({ amount: "300", expiresInMinutes: -1 });
    const ahead = await checkout.createInvoice({ amount: "500", orderId: "order-3" });
    await checkout.reserve(body(ahead, await signSplitFor(checkout, ahead, poor, { validMinutes: 600 })));
    const link = await checkout.createLink({ amount: "3000", memo: "One voice line" });
    // two payments through the link by one payer: the wallet gives the second the reference id#1
    const fan = ethers.Wallet.createRandom();
    await token.mint(fan.address, yen(10000));
    await relayPay(fan, yen(3000), W.linkRef(link.id, 0));
    await relayPay(fan, yen(3000), W.linkRef(link.id, 1));
    await relayPay(buyer, yen(450), W.randomRef()); // a payment to this shop that this server never saw

    const list = await checkout.api.payments({ limit: 100 });
    const by = (pred) => list.data.filter(pred);
    expect(list.counts).to.deep.equal({ all: 7, paid: 4, reserved: 1, open: 1, expired: 1, cancelled: 0 });
    const inv = by((p) => p.invoiceId === paid.id);
    expect(inv).to.have.length(1);
    expect(inv[0]).to.include({ id: paid.id, source: "invoice", status: "paid", orderId: "order-1", memo: "Voice pack", amount: "1200", fee: "1", net: "1199", payer: buyer.address });
    expect(inv[0].txHash).to.match(/^0x[0-9a-f]{64}$/);
    expect(Date.parse(inv[0].paidAt)).to.equal((await ethers.provider.getBlock(inv[0].blockNumber)).timestamp * 1000);
    expect(by((p) => p.id === open.id)[0]).to.include({ status: "open", orderId: "order-2", payer: null, txHash: null, fee: "1" });
    expect(by((p) => p.id === expired.id)[0]).to.include({ status: "expired" });
    expect(by((p) => p.id === ahead.id)[0]).to.include({ status: "reserved", payer: poor.address });
    const lp = by((p) => p.link && p.link.id === link.id);
    expect(lp).to.have.length(2);
    for (const p of lp) expect(p).to.include({ source: "link", status: "paid", memo: "One voice line", amount: "3000", fee: "1", payer: fan.address });
    expect(lp[0].id).to.match(/^0x[0-9a-f]{64}-\d+$/);
    const other = by((p) => p.source === "other");
    expect(other).to.have.length(1);
    expect(other[0]).to.include({ status: "paid", amount: "450", payer: buyer.address });
    // newest first
    for (let i = 1; i < list.data.length; i++) {
      const t = (p) => Date.parse(p.paidAt || p.reservedAt || p.createdAt);
      expect(t(list.data[i - 1])).to.be.at.least(t(list.data[i]));
    }
    // links with what came through them; the shop with its balance and what waits for funds
    const links = await checkout.api.links();
    expect(links.data).to.have.length(1);
    expect(links.data[0]).to.include({ id: link.id, amount: "3000", memo: "One voice line", url: link.url, count: 2, total: "6000" });
    const s = await checkout.api.shop();
    expect(s).to.include({ object: "shop", name: "Test shop", payee: shop.address, currency: "JPYC", decimals: 18, test: true, links: true, fee: "1", webhooks: 0, access: "full" });
    expect(s.balance).to.equal(ethers.formatUnits(await token.balanceOf(shop.address), 18).replace(/\.0$/, ""));
    expect(s.waiting).to.deep.equal({ amount: "500", count: 1 });
    expect((await checkout.api.summary({})).gross).to.equal("7650");
    // a second look reads only the new blocks and gives the same answer
    await sleep(1100);
    expect(await checkout.api.payments({ limit: 100 })).to.deep.equal(list);
    // when the funds arrive, the signed-ahead payment keeps its id and becomes paid
    await token.mint(poor.address, yen(1000));
    await checkout.settle(ahead.id);
    expect(await checkout.api.payment(ahead.id)).to.include({ id: ahead.id, status: "paid", source: "invoice", orderId: "order-3" });
  });

  it("a lost database loses no sales: the chain alone rebuilds them", async () => {
    const before = shopCheckout();
    for (const amount of ["1200", "800"]) {
      const inv = await before.createInvoice({ amount });
      await before.submit(body(inv, await signSplitFor(before, inv)));
    }
    const after = shopCheckout(); // a new process with an empty store
    const list = await after.api.payments();
    expect(list.data.map((p) => [p.status, p.source, p.amount, p.payer])).to.deep.equal([
      ["paid", "other", "800", buyer.address],
      ["paid", "other", "1200", buyer.address],
    ]);
  });

  it("reads the chain in pieces the node accepts, and only this shop's payments in this token", async () => {
    const checkout = shopCheckout({ logChunk: 2 });
    const inv = await checkout.createInvoice({ amount: "100" });
    await checkout.submit(body(inv, await signSplitFor(checkout, inv)));
    // a payment to another shop through the same splitter does not show up
    const elsewhere = createCheckout({ token: token.target, tokenName: "JPY Coin", tokenVersion: "1", decimals: 18, chainId: 31337, symbol: "JPYC", payee: project.address, provider: ethers.provider, gasWallet: gas, splitter: splitter.target, fee: "1", feeRecipient: shop.address });
    const inv2 = await elsewhere.createInvoice({ amount: "999" });
    await elsewhere.submit(body(inv2, await sdk(buyer).signSplit({ splitter: splitter.target, orderId: inv2.id, payee: project.address, amount: "999", fee: "1", feeRecipient: shop.address })));
    expect((await checkout.api.payments()).data.map((p) => p.invoiceId)).to.deep.equal([inv.id]);
  });

  it("a payment link opens the passkey wallet with this shop, the amount and the link's id", async () => {
    const checkout = shopCheckout();
    const link = await checkout.api.createLink({ amount: "1500", memo: "Commission" });
    expect(link).to.include({ object: "link", amount: "1500", memo: "Commission", count: 0, total: "0" });
    expect(link.url.startsWith(WALLET + "#pay?")).to.equal(true);
    expect(W.route(new URL(link.url).hash)).to.include({ name: "pay", to: shop.address, amount: "1500", memo: "Commission", id: link.id });
    let err;
    try {
      await checkout.createLink({ amount: "0" });
    } catch (e) {
      err = e.code;
    }
    expect(err).to.equal("bad_amount");
    try {
      await shopCheckout({ walletUrl: undefined }).createLink({ amount: "1" });
    } catch (e) {
      err = e.code;
    }
    expect(err).to.equal("no_wallet");
  });

  it("HTTP: a key for everything, a key that only reads, other sites only when allowed, and a dashboard page that uses the API", async () => {
    const checkout = shopCheckout({ readKey: READ, apiOrigins: ["https://my-dashboard.example"] });
    const inv = await checkout.createInvoice({ amount: "1200", orderId: "order-9" });
    await checkout.submit(body(inv, await signSplitFor(checkout, inv)));
    const { base, close } = await serve(checkout);
    const auth = (k, extra = {}) => ({ headers: Object.assign({ authorization: "Bearer " + k }, extra) });
    const post = (k, path, data) => fetch(base + path, { method: "POST", headers: { authorization: "Bearer " + k, "content-type": "application/json" }, body: JSON.stringify(data) });
    try {
      // the page: no data in it, and only its own script runs
      const page = await fetch(`${base}/dashboard`);
      expect(page.status).to.equal(200);
      const csp = page.headers.get("content-security-policy");
      const nonce = csp.match(/script-src 'nonce-([^']+)'/)[1];
      const html = await page.text();
      expect(html).to.include(`<script nonce="${nonce}">`).and.include(`<style nonce="${nonce}">`).and.include("/v1/");
      expect(html).to.not.include("__NONCE__").and.not.include("order-9");
      expect(csp).to.include("default-src 'none'").and.include("frame-ancestors 'none'").and.include("connect-src 'self'");
      expect(page.headers.get("x-frame-options")).to.equal("DENY");
      expect((await fetch(`${base}/dashboard/`)).headers.get("content-security-policy")).to.not.include(nonce);
      // the register: the same rules, with the QR code library inlined under the same nonce
      const reg = await fetch(`${base}/register`);
      expect(reg.status).to.equal(200);
      const rcsp = reg.headers.get("content-security-policy");
      const rnonce = rcsp.match(/script-src 'nonce-([^']+)'/)[1];
      const rhtml = await reg.text();
      expect(rhtml).to.include(`<script nonce="${rnonce}">`).and.include("qrcode").and.include("/links");
      expect(rhtml).to.not.include("__NONCE__");
      expect(rcsp).to.include("default-src 'none'").and.include("img-src data:");

      // keys
      expect((await fetch(`${base}/v1/shop`)).status).to.equal(401);
      const wrong = await fetch(`${base}/v1/shop`, auth(KEY + "x"));
      expect([wrong.status, (await wrong.json()).error.code]).to.deep.equal([401, "unauthorized"]);
      expect(await (await fetch(`${base}/v1/shop`, auth(KEY))).json()).to.include({ name: "Test shop", access: "full" });
      expect(await (await fetch(`${base}/v1/shop`, auth(READ))).json()).to.include({ access: "read" });
      const ro = await post(READ, "/v1/links", { amount: "100" });
      expect([ro.status, (await ro.json()).error.code]).to.deep.equal([403, "read_only"]);

      // payments
      const list = await (await fetch(`${base}/v1/payments?status=paid`, auth(READ))).json();
      expect(list.data.map((p) => [p.id, p.orderId, p.status])).to.deep.equal([[inv.id, "order-9", "paid"]]);
      expect(await (await fetch(`${base}/v1/payments/${inv.id}`, auth(READ))).json()).to.deep.equal(list.data[0]);
      const missing = await fetch(`${base}/v1/payments/nope`, auth(READ));
      expect([missing.status, (await missing.json()).error.code]).to.deep.equal([404, "not_found"]);
      expect((await fetch(`${base}/v1/payments/%E0%A4%A`, auth(READ))).status).to.equal(404);
      const bad = await fetch(`${base}/v1/payments?limit=500`, auth(READ));
      expect([bad.status, (await bad.json()).error.code]).to.deep.equal([400, "bad_request"]);

      // an invoice made over HTTP, for a shop whose own server is not Node
      const made = await (await post(KEY, "/v1/invoices", { amount: "800", orderId: 42, memo: "From PHP" })).json();
      expect(made).to.include({ object: "payment", status: "open", amount: "800", orderId: "42", memo: "From PHP", source: "invoice" });
      expect(made.id).to.match(/^inv_[0-9a-f]{32}$/);
      expect((await (await fetch(`${base}/invoice/${made.id}`)).json()).amount).to.equal("800"); // what the pay button reads
      expect((await post(KEY, "/v1/invoices", { amount: "800", expiresInMinutes: 0 })).status).to.equal(400);
      const open = await (await fetch(`${base}/v1/payments?status=open`, auth(KEY))).json();
      expect(open.data.map((p) => p.id)).to.deep.equal([made.id]);

      // links, totals, customers, CSV
      const link = await (await post(KEY, "/v1/links", { amount: "3000", memo: "Line" })).json();
      expect(link.url).to.include(`#pay?to=${shop.address}&amount=3000&memo=Line&id=lnk_`);
      expect((await (await fetch(`${base}/v1/links`, auth(READ))).json()).data.map((l) => l.id)).to.deep.equal([link.id]);
      const sum = await (await fetch(`${base}/v1/summary?by=day&tz=Asia/Tokyo`, auth(READ))).json();
      expect(sum).to.include({ gross: "1200", count: 1, customers: 1, newCustomers: 1, by: "day" });
      expect(sum.series.reduce((n, b) => n + b.count, 0)).to.equal(1);
      expect((await (await fetch(`${base}/v1/customers`, auth(READ))).json()).data.map((c) => [c.payer, c.total])).to.deep.equal([[buyer.address, "1200"]]);
      const csv = await fetch(`${base}/v1/payments?format=csv&lang=ja&tz=Asia/Tokyo`, auth(READ));
      expect(csv.headers.get("content-type")).to.include("text/csv");
      const bytes = Buffer.from(await csv.arrayBuffer());
      expect([...bytes.subarray(0, 3)]).to.deep.equal([0xef, 0xbb, 0xbf]); // the BOM (text() would drop it)
      const text = bytes.toString("utf8");
      expect(text).to.include("注文番号").and.include("order-9").and.include("From PHP");
      expect((await fetch(`${base}/v1/nope`, auth(READ))).status).to.equal(404);

      // other sites: only the allowed origin may read from the browser
      const yes = await fetch(`${base}/v1/shop`, auth(READ, { origin: "https://my-dashboard.example" }));
      expect(yes.headers.get("access-control-allow-origin")).to.equal("https://my-dashboard.example");
      const no = await fetch(`${base}/v1/shop`, auth(READ, { origin: "https://evil.example" }));
      expect(no.headers.get("access-control-allow-origin")).to.equal(null);
      const pre = await fetch(`${base}/v1/payments`, { method: "OPTIONS", headers: { origin: "https://my-dashboard.example", "access-control-request-method": "GET", "access-control-request-headers": "authorization" } });
      expect(pre.status).to.equal(204);
      expect(pre.headers.get("access-control-allow-origin")).to.equal("https://my-dashboard.example");
      expect(pre.headers.get("access-control-allow-headers")).to.include("authorization");
    } finally {
      close();
    }
  });

  it("without a key there is no API and no dashboard; bad settings are refused", async () => {
    const { base, close } = await serve(shopCheckout({ apiKey: undefined }));
    try {
      expect((await fetch(`${base}/dashboard`)).status).to.equal(404);
      expect((await fetch(`${base}/v1/shop`, { headers: { authorization: "Bearer anything" } })).status).to.equal(404);
    } finally {
      close();
    }
    const noPage = await serve(shopCheckout({ dashboard: false }));
    try {
      expect((await fetch(`${noPage.base}/dashboard`)).status).to.equal(404);
      expect((await fetch(`${noPage.base}/v1/shop`, { headers: { authorization: "Bearer " + KEY } })).status).to.equal(200);
    } finally {
      noPage.close();
    }
    expect(fails(() => shopCheckout({ apiKey: "short" }))).to.equal("bad_config");
    expect(fails(() => shopCheckout({ readKey: KEY }))).to.equal("bad_config");
    expect(fails(() => shopCheckout({ dashboardKey: KEY }))).to.equal("bad_config");
    for (const origin of ["*", "https://x.example/", "https://x.example/path", "null"]) expect(fails(() => shopCheckout({ apiOrigins: [origin] }))).to.equal("bad_config");
    expect(fails(() => shopCheckout({ webhooks: [{ url: "https://hook.example", secret: "short" }] }))).to.equal("bad_config");
    expect(fails(() => shopCheckout({ webhooks: [{ url: "ftp://hook.example", secret: "0123456789abcdef" }] }))).to.equal("bad_config");
  });

  it("webhooks: every payment to the shop and every signature made ahead, signed, retried, sent once, and caught up after a restart", async () => {
    const SECRET = "whsec-for-tests-0123456789";
    const got = [];
    let failFirst = true;
    const rx = http.createServer((req, res) => {
      let raw = "";
      req.on("data", (c) => (raw += c));
      req.on("end", () => {
        got.push({ raw, sig: req.headers["yenrail-signature"], body: JSON.parse(raw), status: failFirst ? 500 : 200 });
        res.statusCode = failFirst ? 500 : 200;
        failFirst = false;
        res.end();
      });
    });
    await new Promise((ok) => rx.listen(0, "127.0.0.1", ok));
    const hooks = [{ url: `http://127.0.0.1:${rx.address().port}/hook`, secret: SECRET }];
    const store = mapStore();
    try {
      // a payment from before webhooks were turned on is never sent
      const pre = shopCheckout();
      const old = await pre.createInvoice({ amount: "999" });
      await pre.submit(body(old, await signSplitFor(pre, old)));

      const checkout = shopCheckout({ store, webhooks: hooks, webhookRetryMs: [30, 30] });
      await sleep(100); // it notes where the chain is
      const inv = await checkout.createInvoice({ amount: "1200", orderId: "order-1" });
      await checkout.submit(body(inv, await signSplitFor(checkout, inv)));
      await until(() => got.filter((g) => g.body.type === "payment.paid").length >= 2); // the first try got a 500
      const [first, retry] = got;
      expect(first.status).to.equal(500);
      expect(retry.body.id).to.equal(first.body.id);
      expect(retry.body).to.include({ object: "event", type: "payment.paid" });
      expect(retry.body.data).to.include({ object: "payment", id: inv.id, status: "paid", orderId: "order-1", amount: "1200", fee: "1", net: "1199", payer: buyer.address });
      expect(verifyWebhook(retry.raw, retry.sig, SECRET)).to.equal(true);
      expect(verifyWebhook(retry.raw, retry.sig, SECRET + "x")).to.equal(false);

      // signed ahead by a buyer whose tokens have not arrived
      const ahead = await checkout.createInvoice({ amount: "500" });
      await checkout.reserve(body(ahead, await signSplitFor(checkout, ahead, poor, { validMinutes: 600 })));
      await until(() => got.some((g) => g.body.type === "payment.reserved"));
      expect(got.find((g) => g.body.type === "payment.reserved").body.data).to.include({ id: ahead.id, status: "reserved", payer: poor.address });

      // a payment through a link never touches this server: watch() finds it on chain
      const link = await checkout.createLink({ amount: "3000", memo: "Line" });
      await relayPay(buyer, yen(3000), W.linkRef(link.id, 0));
      const stop = checkout.watch(40);
      await until(() => got.some((g) => g.body.data && g.body.data.source === "link"));
      stop();
      await sleep(150);

      // paid while the server was down: the next start sends it
      await relayPay(buyer, yen(450), W.randomRef());
      const again = shopCheckout({ store, webhooks: hooks, webhookRetryMs: [30] });
      const stop2 = again.watch(40);
      await until(() => got.some((g) => g.body.data && g.body.data.amount === "450"));
      stop2();
      await sleep(150);

      const paidIds = got.filter((g) => g.body.type === "payment.paid" && g.status === 200).map((g) => g.body.data.id);
      expect(paidIds).to.have.length(3); // each payment once
      expect(new Set(paidIds).size).to.equal(3);
      expect(paidIds).to.not.include(old.id);
      expect((await again.api.shop()).webhooks).to.equal(1);
      const pong = await again.api.testWebhooks();
      expect(pong.data).to.deep.equal([{ url: hooks[0].url, ok: true, status: 200 }]);
      expect(got[got.length - 1].body.type).to.equal("ping");
    } finally {
      rx.close();
    }
  });
});
