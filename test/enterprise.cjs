// What a company asks of a payment system before it signs: refunds, cancelling, safe retries (idempotency), notices
// that survive a restart, health and metrics, a scheduled check against the chain, and receipts for Japan's invoice system.
const { expect } = require("chai");
const { ethers, network } = require("hardhat");
const http = require("node:http");
const Yenrail = require("../sdk/yenrail.js");
const { createCheckout, verifyWebhook } = require("../server/checkout.cjs");
const { createPayRelay } = require("../server/pay-relay.cjs");
const W = require("../wallet/core.js");
const R = require("../server/receipt.cjs");
const { xpubFromPhrase, receivingWallets } = require("../server/receiving.cjs");
const { yen } = require("./helpers.cjs");

const sleep = (ms) => new Promise((ok) => setTimeout(ok, ms));
async function until(check, ms = 5000) {
  const t0 = Date.now();
  while (!(await check())) {
    if (Date.now() - t0 > ms) throw new Error("timed out");
    await sleep(20);
  }
}
const codeOf = async (p) => {
  try {
    await p;
  } catch (e) {
    return e.code;
  }
  return null;
};

describe("Receipts for Japan (pure)", () => {
  const D = 18;
  it("the tax inside a tax-included total, rounded once per rate the way the shop chose", () => {
    expect(R.taxIn(yen(1100), 10, D)).to.equal(yen(100));
    expect(R.taxIn(yen(1000), 10, D, "floor")).to.equal(yen(90)); // 90.9
    expect(R.taxIn(yen(1000), 10, D, "round")).to.equal(yen(91));
    expect(R.taxIn(yen(1000), 10, D, "ceil")).to.equal(yen(91));
    expect(R.taxIn(yen(540), 8, D)).to.equal(yen(40));
    expect(R.taxIn(yen(500), 0, D)).to.equal(0n);
  });

  it("items by rate: the total is their sum, 8% is the reduced rate, and a wrong sum or rate is refused", () => {
    const t = R.taxOf({ items: [{ name: "Book", amount: "1100", taxRate: 10 }, { name: "Lunch", amount: "540", taxRate: 8 }, { name: "Pen", amount: "220", taxRate: 10 }] }, D);
    expect(t.total).to.equal(yen(1860));
    expect(R.taxLines(t.tax, D)).to.deep.equal([{ rate: 10, reduced: false, total: "1320", tax: "120" }, { rate: 8, reduced: true, total: "540", tax: "40" }]);
    expect(R.taxOf({ amount: "1200" }, D)).to.deep.equal({ total: yen(1200), tax: null });
    expect(R.taxLines(R.taxOf({ amount: "1200", taxRate: 10 }, D).tax, D)).to.deep.equal([{ rate: 10, reduced: false, total: "1200", tax: "109" }]);
    const bad = (input) => {
      try {
        R.taxOf(input, D);
      } catch (e) {
        return e.code;
      }
      return null;
    };
    expect(bad({ amount: "1000", items: [{ name: "x", amount: "900", taxRate: 10 }] })).to.equal("bad_amount");
    expect(bad({ amount: "1000", taxRate: 5 })).to.equal("bad_request");
    expect(bad({ items: [{ amount: "100", taxRate: 10 }] })).to.equal("bad_request"); // no name
    expect(bad({ items: [] })).to.equal("bad_request");
    expect(bad({ amount: "0" })).to.equal("bad_amount");
  });

  it("a qualified simplified invoice only with a registration number and a rate; the page escapes what the shop wrote", () => {
    const inv = { id: "inv_" + "a".repeat(32), status: "paid", amount: "1640", memo: "<script>alert(1)</script>", orderId: "A-1", paidAt: Date.parse("2026-12-31T15:30:00Z"), payer: "0x" + "1".repeat(40), txHash: "0x" + "2".repeat(64), tax: R.taxOf({ items: [{ name: "Script <b>", amount: "1100", taxRate: 10 }, { name: "Lunch", amount: "540", taxRate: 8 }] }, D).tax };
    const shop = { issuer: R.checkIssuer({ name: "Example K.K.", registrationNumber: "T1234567890123" }), symbol: "JPYC", decimals: D, chainName: "Polygon", explorer: "https://scan.example/tx/" };
    const r = R.receiptOf(inv, shop);
    expect(r).to.include({ object: "receipt", kind: "qualified_simplified_invoice", date: "2027-01-01", total: "1640", currency: "JPYC" }); // the date is Japan's
    expect(r.tax).to.deep.equal([{ rate: 10, reduced: false, total: "1100", tax: "100" }, { rate: 8, reduced: true, total: "540", tax: "40" }]);
    expect(r.payment).to.include({ method: "JPYC (Polygon)", explorerUrl: "https://scan.example/tx/" + inv.txHash });
    const html = R.receiptHtml(r, "N0nce");
    expect(html).to.include("適格簡易請求書").and.include("T1234567890123").and.include("Script &lt;b&gt;").and.include("軽減税率").and.include('<style nonce="N0nce">');
    expect(html).to.not.include("<b>").and.not.include("<script");
    // no number, or no rate: a plain receipt that claims nothing
    expect(R.receiptOf(inv, Object.assign({}, shop, { issuer: R.checkIssuer({ name: "Example" }) })).kind).to.equal("receipt");
    const plain = R.receiptOf(Object.assign({}, inv, { tax: null }), shop);
    expect(plain.kind).to.equal("receipt");
    expect(R.receiptHtml(plain)).to.not.include("適格簡易請求書");
    expect(() => R.receiptOf(Object.assign({}, inv, { status: "open" }), shop)).to.throw(/once the invoice is paid/);
    expect(() => R.checkIssuer({ name: "x", registrationNumber: "1234567890123" })).to.throw(/T and 13 digits/);
    expect(() => R.checkIssuer({ registrationNumber: "T1234567890123" })).to.throw(/name is required/);
  });
});

describe("For companies: refunds, cancelling, retries, notices, health", () => {
  let token, splitter, buyer, shop, gas, project, other;
  const KEY = "api-key-for-tests-0123456789";
  const SECRET = "whsec-for-tests-0123456789";
  const mapStore = () => {
    const m = new Map();
    return { m, get: (id) => m.get(id) || null, set: (id, v) => void m.set(id, v), del: (id) => void m.delete(id), list: (prefix = "") => [...m.entries()].filter(([k]) => k.startsWith(prefix)).map(([, v]) => v) };
  };
  const shopCheckout = (extra = {}) =>
    createCheckout(Object.assign({
      token: token.target, tokenName: "JPY Coin", tokenVersion: "1", decimals: 18, chainId: 31337, symbol: "JPYC",
      payee: shop.address, provider: ethers.provider, gasWallet: gas, splitter: splitter.target, fee: "1", feeRecipient: project.address,
      apiKey: KEY, shopName: "Test shop", fromBlock: 0, verifyEveryMs: 0,
    }, extra));
  const sdk = (signer) => Yenrail({ token: token.target, tokenName: "JPY Coin", tokenVersion: "1", decimals: 18, chainId: 31337, provider: network.provider, account: signer.address, pollMs: 5 });
  const signFor = (checkout, inv, signer = buyer) => {
    const v = checkout.publicView(inv);
    return sdk(signer).signSplit({ splitter: v.splitter, orderId: inv.id, payee: v.payee, amount: v.amount, fee: v.fee, feeRecipient: v.feeRecipient });
  };
  const body = (inv, d) => ({ invoiceId: inv.id, payer: d.payer, validBefore: d.validBefore, sig: d.sig });
  const pay = async (checkout, input, signer = buyer) => {
    const inv = await checkout.createInvoice(input);
    await checkout.submit(body(inv, await signFor(checkout, inv, signer)));
    return inv;
  };
  const signRefund = (signer, refund) => signer.signTypedData(refund.sign.domain, refund.sign.types, refund.sign.message);
  async function serve(checkout) {
    const server = http.createServer((req, res) => {
      req.url = req.url.replace(/^\/pay/, "");
      checkout.handler(req, res);
    });
    await new Promise((ok) => server.listen(0, "127.0.0.1", ok));
    return { base: `http://127.0.0.1:${server.address().port}/pay`, close: () => server.close() };
  }
  async function receiver(answer = () => 200) {
    const got = [];
    const rx = http.createServer((req, res) => {
      let raw = "";
      req.on("data", (c) => (raw += c));
      req.on("end", () => {
        const status = answer(got.length);
        got.push({ raw, sig: req.headers["yenrail-signature"], body: JSON.parse(raw), status });
        res.statusCode = status;
        res.end();
      });
    });
    await new Promise((ok) => rx.listen(0, "127.0.0.1", ok));
    return { got, url: `http://127.0.0.1:${rx.address().port}/hook`, close: () => rx.close() };
  }

  beforeEach(async () => {
    [buyer, shop, gas, project, other] = await ethers.getSigners();
    token = await (await ethers.getContractFactory("MockToken")).deploy();
    splitter = await (await ethers.getContractFactory("PaySplitter")).deploy();
    await token.mint(buyer.address, yen(100000));
  });

  it("a refund: the shop's wallet signs a transfer back to the payer, the gas wallet sends it, and never more than was paid", async () => {
    const rx = await receiver();
    const checkout = shopCheckout({ webhooks: [{ url: rx.url, secret: SECRET }] });
    await sleep(50);
    try {
      const first = await pay(checkout, { amount: "1200", orderId: "order-1" });
      await pay(checkout, { amount: "500" }); // so the shop's wallet holds enough to send all of the first back (the fee is not returned to it)
      const before = await token.balanceOf(buyer.address);

      // part of it
      const part = await checkout.createRefund({ payment: first.id, amount: "200", reason: "One line was wrong" });
      expect(part).to.include({ object: "refund", status: "open", payment: first.id, orderId: "order-1", amount: "200", from: shop.address, to: buyer.address, reason: "One line was wrong", txHash: null });
      expect(part.sign.message).to.include({ from: shop.address, to: buyer.address, value: yen(200).toString() });
      // only the wallet the refund is from can sign it
      expect(await codeOf(checkout.submitRefund(part.id, { signature: await signRefund(other, part) }))).to.equal("rejected");
      expect(await codeOf(checkout.submitRefund(part.id, { signature: "0x1234" }))).to.equal("rejected");
      const done = await checkout.submitRefund(part.id, { signature: await signRefund(shop, part) });
      expect(done).to.include({ status: "refunded", sign: null });
      expect(done.txHash).to.match(/^0x[0-9a-f]{64}$/);
      expect((await token.balanceOf(buyer.address)) - before).to.equal(yen(200));
      expect(await checkout.submitRefund(part.id, { signature: await signRefund(shop, part) })).to.include({ status: "refunded", txHash: done.txHash }); // sent once

      // never more than what is left, counting refunds made but not signed yet
      expect(await codeOf(checkout.createRefund({ payment: first.id, amount: "1001" }))).to.equal("bad_amount");
      const rest = await checkout.createRefund({ payment: first.id }); // all that is left
      expect(rest.amount).to.equal("1000");
      expect(await codeOf(checkout.createRefund({ payment: first.id, amount: "1" }))).to.equal("bad_amount");
      const two = await Promise.all([checkout.cancelRefund(rest.id), checkout.cancelRefund(rest.id)]);
      expect(two[0].status).to.equal("cancelled");
      expect(await codeOf(checkout.submitRefund(rest.id, { signature: await signRefund(shop, rest) }))).to.equal("not_open");
      const again = await checkout.createRefund({ payment: first.id });
      await checkout.submitRefund(again.id, { signature: await signRefund(shop, again) });
      expect((await token.balanceOf(buyer.address)) - before).to.equal(yen(1200));
      expect(await codeOf(checkout.createRefund({ payment: first.id }))).to.equal("bad_amount");

      // the payment, the totals, the list and the CSV show it
      expect(await checkout.api.payment(first.id)).to.include({ status: "paid", amount: "1200", refunded: "1200" });
      expect(await checkout.api.summary({})).to.include({ gross: "1700", refunded: "1200" });
      const list = await checkout.api.refunds({ payment: first.id });
      expect(list.data.map((f) => [f.status, f.amount])).to.have.deep.members([["refunded", "200"], ["cancelled", "1000"], ["refunded", "1000"]]);
      expect((await checkout.api.refunds({ status: "refunded" })).total).to.equal(2);
      const csv = await checkout.api.refundsCsv({ lang: "ja", tz: "Asia/Tokyo", status: "refunded" });
      expect(csv.split("\r\n")[0]).to.equal("﻿日時,状態,金額,通貨,支払い,注文番号,理由,返金元,返金先,取引,ID");
      expect(csv.trim().split("\r\n")).to.have.length(3);

      // and the shop is told, signed, once per refund
      await until(() => rx.got.filter((g) => g.body.type === "payment.refunded").length >= 2);
      const note = rx.got.find((g) => g.body.type === "payment.refunded");
      expect(verifyWebhook(note.raw, note.sig, SECRET)).to.equal(true);
      expect(note.body.data).to.include({ object: "payment", id: first.id, refunded: "200" });
      expect(note.body.data.refund).to.include({ object: "refund", id: part.id, status: "refunded", amount: "200" });

      // not a payment, not paid, a payer refunding themself
      const open = await checkout.createInvoice({ amount: "300" });
      expect(await codeOf(checkout.createRefund({ payment: open.id }))).to.equal("not_paid");
      expect(await codeOf(checkout.createRefund({ payment: "inv_" + "0".repeat(32) }))).to.equal("not_found");
      expect(await codeOf(checkout.createRefund({ payment: (await pay(checkout, { amount: "100" })).id, from: buyer.address }))).to.equal("bad_request");
    } finally {
      rx.close();
    }
  });

  it("a refund the shop sends itself: any transfer of that amount to the payer, counted for one refund only", async () => {
    const checkout = shopCheckout();
    const a = await pay(checkout, { amount: "700" });
    const b = await pay(checkout, { amount: "700" });
    const ra = await checkout.createRefund({ payment: a.id, amount: "300" });
    const rb = await checkout.createRefund({ payment: b.id, amount: "300" });
    await token.mint(other.address, yen(1000)); // the shop's treasury wallet, not the receiving one
    const wrong = await token.connect(other).transfer(buyer.address, yen(299));
    expect(await codeOf(checkout.confirmRefund(ra.id, { txHash: wrong.hash }))).to.equal("not_refunded");
    expect(await codeOf(checkout.confirmRefund(ra.id, { txHash: "0x12" }))).to.equal("bad_tx");
    const tx = await token.connect(other).transfer(buyer.address, yen(300));
    expect(await checkout.confirmRefund(ra.id, { txHash: tx.hash })).to.include({ status: "refunded", txHash: tx.hash });
    expect(await codeOf(checkout.confirmRefund(rb.id, { txHash: tx.hash }))).to.equal("tx_used"); // one transfer cannot settle two refunds
    expect(await checkout.confirmRefund(ra.id, { txHash: tx.hash })).to.include({ status: "refunded" });
    expect((await checkout.api.payment(b.id)).refunded).to.equal("0");
  });

  it("with an address per order, the order's own key signs the refund; the server still holds only the xpub", async () => {
    const phrase = "test test test test test test test test test test test junk";
    const checkout = shopCheckout({ payee: undefined, payeeKey: xpubFromPhrase(phrase) });
    const inv = await pay(checkout, { amount: "1200" });
    const [w0] = receivingWallets(phrase, 1);
    expect(inv.payee).to.equal(w0.address);
    // the order's address received 1199 (1 went to the fee), so all 1200 cannot come from it
    const all = await checkout.createRefund({ payment: inv.id });
    expect(await codeOf(checkout.submitRefund(all.id, { signature: await signRefund(w0, all) }))).to.equal("rejected");
    await checkout.cancelRefund(all.id);
    const part = await checkout.createRefund({ payment: inv.id, amount: "1199" });
    expect(part.from).to.equal(w0.address);
    const before = await token.balanceOf(buyer.address);
    await checkout.submitRefund(part.id, { signature: await signRefund(w0, part) });
    expect((await token.balanceOf(buyer.address)) - before).to.equal(yen(1199));
    expect(await token.balanceOf(w0.address)).to.equal(0n);
    // the last 1 from another wallet of the shop
    await token.mint(other.address, yen(10));
    const last = await checkout.createRefund({ payment: inv.id, from: other.address });
    expect(last).to.include({ amount: "1", from: other.address });
    await checkout.submitRefund(last.id, { signature: await signRefund(other, last) });
    expect((await checkout.api.payment(inv.id)).refunded).to.equal("1200");
  });

  it("a cancelled invoice takes no payment; a paid one cannot be cancelled", async () => {
    const checkout = shopCheckout();
    const inv = await checkout.createInvoice({ amount: "800", orderId: "order-7", metadata: { cart: "c-1" } });
    const signed = await signFor(checkout, inv);
    expect((await checkout.api.cancelInvoice(inv.id)).status).to.equal("cancelled");
    expect(await codeOf(checkout.submit(body(inv, signed)))).to.equal("cancelled");
    expect(await codeOf(checkout.reserve(body(inv, signed)))).to.equal("cancelled");
    expect(checkout.publicView(await checkout.get(inv.id)).status).to.equal("cancelled");
    const list = await checkout.api.payments({ orderId: "order-7" });
    expect(list.data).to.have.length(1);
    expect(list.data[0]).to.include({ status: "cancelled", orderId: "order-7" });
    expect(list.data[0].metadata).to.deep.equal({ cart: "c-1" });
    expect(list.counts.cancelled).to.equal(1);
    expect((await checkout.api.payments({ status: "cancelled" })).total).to.equal(1);
    expect((await checkout.api.payments({ orderId: "nope" })).total).to.equal(0);
    const paid = await pay(checkout, { amount: "100" });
    expect(await codeOf(checkout.cancelInvoice(paid.id))).to.equal("already_paid");
    expect(await codeOf(checkout.createInvoice({ amount: "100", metadata: { a: 1 } }))).to.equal("bad_request");
  });

  it("HTTP: a retried POST with the same Idempotency-Key is done once; the new routes answer; other sites may use the pay routes only when allowed", async () => {
    const checkout = shopCheckout({ payOrigins: ["https://shop.example"], issuer: { name: "Example K.K.", registrationNumber: "T1234567890123" } });
    const { base, close } = await serve(checkout);
    const post = (path, data, headers = {}) => fetch(base + path, { method: "POST", headers: Object.assign({ authorization: "Bearer " + KEY, "content-type": "application/json" }, headers), body: JSON.stringify(data || {}) });
    const get = (path) => fetch(base + path, { headers: { authorization: "Bearer " + KEY } });
    try {
      const a = await post("/v1/invoices", { amount: "1200", orderId: "o-1" }, { "idempotency-key": "k-1" });
      const b = await post("/v1/invoices", { amount: "1200", orderId: "o-1" }, { "idempotency-key": "k-1" });
      expect(a.headers.get("idempotent-replayed")).to.equal(null);
      expect(b.headers.get("idempotent-replayed")).to.equal("true");
      const [ja, jb] = [await a.json(), await b.json()];
      expect(jb).to.deep.equal(ja);
      const clash = await post("/v1/invoices", { amount: "999" }, { "idempotency-key": "k-1" });
      expect(clash.status).to.equal(409);
      expect((await clash.json()).error.code).to.equal("idempotency_mismatch");
      // two at the same moment: still one invoice
      const both = await Promise.all([post("/v1/invoices", { amount: "50" }, { "idempotency-key": "k-2" }), post("/v1/invoices", { amount: "50" }, { "idempotency-key": "k-2" })]);
      const ids = await Promise.all(both.map(async (r) => (await r.json()).id));
      expect(ids[0]).to.equal(ids[1]);
      // without a key, each POST is its own
      const c = await (await post("/v1/invoices", { amount: "1200", orderId: "o-1" })).json();
      expect(c.id).to.not.equal(ja.id);
      expect((await (await get("/v1/payments?orderId=o-1")).json()).total).to.equal(2);

      // tax by item, cancel, refund, receipt, events, health and metrics over HTTP
      const taxed = await (await post("/v1/invoices", { items: [{ name: "Book", amount: "1100", taxRate: 10 }, { name: "Lunch", amount: "540", taxRate: 8 }] })).json();
      expect(taxed.amount).to.equal("1640");
      expect((await (await post(`/v1/invoices/${c.id}/cancel`)).json()).status).to.equal("cancelled");
      const early = await fetch(`${base}/invoice/${taxed.id}/receipt`);
      expect(early.status).to.equal(409);
      const inv = await checkout.get(taxed.id);
      await checkout.submit(body(inv, await signFor(checkout, inv)));
      const page = await fetch(`${base}/invoice/${taxed.id}/receipt`);
      expect(page.status).to.equal(200);
      expect(page.headers.get("content-security-policy")).to.include("default-src 'none'");
      expect(await page.text()).to.include("適格簡易請求書").and.include("T1234567890123");
      const rj = await (await get(`/v1/payments/${taxed.id}/receipt`)).json();
      expect(rj).to.include({ object: "receipt", kind: "qualified_simplified_invoice", total: "1640" });
      expect((await get(`/v1/payments/${taxed.id}/receipt?format=html`)).headers.get("content-type")).to.include("text/html");
      const refund = await (await post("/v1/refunds", { payment: taxed.id, amount: "540", reason: "Lunch sold out" }, { "idempotency-key": "r-1" })).json();
      expect(refund).to.include({ object: "refund", status: "open", amount: "540" });
      expect((await (await post("/v1/refunds", { payment: taxed.id, amount: "540", reason: "Lunch sold out" }, { "idempotency-key": "r-1" })).json()).id).to.equal(refund.id);
      const sent = await (await post(`/v1/refunds/${refund.id}/submit`, { signature: await signRefund(shop, refund) })).json();
      expect(sent.status).to.equal("refunded");
      expect((await (await get(`/v1/refunds/${refund.id}`)).json()).txHash).to.equal(sent.txHash);
      expect((await (await get("/v1/refunds")).json()).total).to.equal(1);
      expect((await (await get("/v1/refunds?format=csv")).text()).split("\r\n")[0]).to.include("Date,Status,Amount");
      await until(async () => (await checkout.api.events({ type: "payment.refunded" })).total === 1);
      const events = await (await get("/v1/events?type=payment.paid,payment.refunded")).json();
      expect(events.data.map((e) => e.type)).to.include.members(["payment.paid", "payment.refunded"]);
      const one = await (await get(`/v1/events/${events.data[0].id}`)).json();
      expect(one).to.include({ object: "event", id: events.data[0].id });
      expect((await get("/v1/events/evt_nope")).status).to.equal(404);
      const health = await get("/v1/health");
      expect(health.status).to.equal(200);
      const h = await health.json();
      expect(h).to.include({ object: "health", ok: true });
      expect(h.rpc.ok).to.equal(true);
      expect(h.gas).to.include({ address: gas.address, low: null });
      expect(h.store).to.deep.equal({ ok: true });
      const metrics = await (await get("/v1/metrics")).text();
      expect(metrics).to.include("yenrail_up 1").and.include('yenrail_payments_total{result="paid"} 1').and.include("yenrail_refunds_total 1").and.include("# TYPE yenrail_chain_block gauge");
      // no key: the health details and metrics stay closed; the two probes say only yes or no
      expect((await fetch(`${base}/v1/health`)).status).to.equal(401);
      expect(await (await fetch(`${base}/healthz`)).json()).to.deep.equal({ ok: true });
      expect(await (await fetch(`${base}/readyz`)).json()).to.deep.equal({ ok: true });

      // the pay routes from another site: only the origins the shop named
      const ok = await fetch(`${base}/invoice/${ja.id}`, { headers: { origin: "https://shop.example" } });
      expect(ok.headers.get("access-control-allow-origin")).to.equal("https://shop.example");
      expect((await fetch(`${base}/invoice/${ja.id}`, { headers: { origin: "https://evil.example" } })).headers.get("access-control-allow-origin")).to.equal(null);
      const pre = await fetch(`${base}/submit`, { method: "OPTIONS", headers: { origin: "https://shop.example" } });
      expect(pre.status).to.equal(204);
      expect(pre.headers.get("access-control-allow-methods")).to.include("POST");
      expect((await fetch(`${base}/v1/shop`, { headers: { origin: "https://shop.example", authorization: "Bearer " + KEY } })).headers.get("access-control-allow-origin")).to.equal(null); // the API has its own list
    } finally {
      close();
    }
    expect(() => shopCheckout({ payOrigins: ["shop.example"] })).to.throw(/payOrigins/);
    expect(() => shopCheckout({ issuer: { name: "x", registrationNumber: "T1" } })).to.throw(/13 digits/);
    expect(() => shopCheckout({ taxRounding: "up" })).to.throw(/taxRounding/);
  });

  it("notices survive a restart: what an endpoint has not answered is kept in the store and sent by the next process", async () => {
    let up = false;
    const rx = await receiver(() => (up ? 200 : 500));
    const store = mapStore();
    const hooks = [{ url: rx.url, secret: SECRET }];
    try {
      const first = shopCheckout({ store, webhooks: hooks, webhookRetryMs: [60, 60, 60] });
      await sleep(50);
      const inv = await pay(first, { amount: "1200" });
      await until(() => rx.got.length >= 1);
      first.events.stop(); // the process dies with a retry pending
      const tries = rx.got.length;
      const owed = await first.api.events({ type: "payment.paid" });
      expect(owed.data).to.have.length(1);
      expect(owed.data[0].deliveries[0]).to.include({ url: rx.url, status: "pending" });
      expect(owed.data[0].deliveries[0].lastError).to.equal("HTTP 500");
      expect((await first.api.health()).webhooks).to.deep.equal({ endpoints: 1, pending: 1 });

      up = true;
      const second = shopCheckout({ store, webhooks: hooks, webhookRetryMs: [60, 60, 60] });
      await second.tick();
      await until(() => rx.got.some((g) => g.status === 200));
      await until(async () => (await second.api.health()).webhooks.pending === 0);
      const paid = rx.got.filter((g) => g.status === 200);
      expect(paid).to.have.length(1);
      expect(paid[0].body.data).to.include({ id: inv.id, status: "paid" });
      expect(paid[0].body.id).to.equal(rx.got[0].body.id); // the same event id on every try
      expect(rx.got.length).to.be.greaterThan(tries);
      const after = await second.api.event(paid[0].body.id);
      expect(after.deliveries[0]).to.include({ status: "ok", lastStatus: 200 });
      // more ticks send nothing again; a resend is asked for by the shop
      await second.tick();
      await second.tick();
      await sleep(100);
      expect(rx.got.filter((g) => g.status === 200)).to.have.length(1);
      await second.api.resendEvent(paid[0].body.id);
      expect(rx.got.filter((g) => g.status === 200)).to.have.length(2);
      second.events.stop();
    } finally {
      rx.close();
    }
  });

  it("gives up after the last retry, and a shop with no webhooks still has its events to read", async () => {
    const rx = await receiver(() => 500);
    try {
      const checkout = shopCheckout({ webhooks: [{ url: rx.url, secret: SECRET }], webhookRetryMs: [20, 20] });
      await sleep(50);
      await pay(checkout, { amount: "300" });
      await until(() => rx.got.length >= 3);
      await until(async () => (await checkout.api.health()).webhooks.pending === 0);
      const [ev] = (await checkout.api.events()).data;
      expect(ev.deliveries[0]).to.include({ status: "failed", attempts: 3 });
      expect(await checkout.api.metrics()).to.include("yenrail_webhook_gave_up_total 1");
    } finally {
      rx.close();
    }
    const quiet = shopCheckout();
    await sleep(50);
    const inv = await pay(quiet, { amount: "450" });
    await until(async () => (await quiet.api.events()).total === 1);
    const list = await quiet.api.events();
    expect(list.data[0]).to.include({ type: "payment.paid" });
    expect(list.data[0].data.id).to.equal(inv.id);
    expect(list.data[0].deliveries).to.deep.equal([]);
    expect(await codeOf(quiet.api.events({ limit: 0 }))).to.equal("bad_request");
    // kept for a time, then gone: from the list at once, from the store at the next hourly sweep
    const store = mapStore();
    const brief = shopCheckout({ store, eventKeepDays: 1 });
    await sleep(50);
    await pay(brief, { amount: "100" });
    await until(async () => (await brief.api.events()).total === 1);
    const rec = store.list("evt_")[0];
    store.set(rec.id, Object.assign({}, rec, { at: Date.now() - 2 * 86400000 }));
    expect((await brief.api.events()).total).to.equal(0);
    expect(store.list("evt_")).to.have.length(1);
    expect(await brief.events.prune()).to.equal(1);
    expect(store.list("evt_")).to.have.length(0);
  });

  it("a shop's own relay: it sends payments to the shop's addresses only, and refuses a screened wallet", async () => {
    const phrase = "test test test test test test test test test test test junk";
    const checkout = shopCheckout({ payee: undefined, payeeKey: xpubFromPhrase(phrase), walletUrl: "https://wallet.example/" });
    const relaySigner = other;
    const blocked = ethers.Wallet.createRandom();
    const relay = createPayRelay({ signer: relaySigner, splitter: splitter.target, token: token.target, symbol: "JPYC", decimals: 18, minFee: "1", payees: checkout.ownsAddress, screen: async (a) => a.toLowerCase() === blocked.address.toLowerCase() });
    expect((await relay.info()).scope).to.equal("own_shop");
    const send = async (signer, payee, total, ref) => {
      const vb = (await ethers.provider.getBlock("latest")).timestamp + 600;
      const typed = W.splitTyped({ token: { address: token.target, name: "JPY Coin", version: "1", decimals: 18 }, chainId: 31337, payer: signer.address, splitter: splitter.target, payee, total, ref, fee: yen(1), feeRecipient: relaySigner.address, validBefore: vb });
      return relay.pay({ token: token.target, payer: signer.address, payee, amount: total.toString(), ref, fee: yen(1).toString(), feeRecipient: relaySigner.address, validAfter: "0", validBefore: String(vb), sig: await W.sign(signer, typed) });
    };
    const link = await checkout.createLink({ amount: "3000", memo: "One line" });
    expect(await checkout.ownsAddress(link.payee)).to.equal(true);
    expect(await checkout.ownsAddress(project.address)).to.equal(false);
    await send(buyer, link.payee, yen(3000), W.linkRef(link.id, 0));
    expect(await token.balanceOf(link.payee)).to.equal(yen(2999));
    // a transfer between two other people is not this relay's business
    expect(await codeOf(send(buyer, project.address, yen(500), W.randomRef()))).to.equal("payee_not_served");
    await token.mint(blocked.address, yen(5000));
    expect(await codeOf(send(blocked, link.payee, yen(3000), W.linkRef(link.id, 1)))).to.equal("refused");
    // an open relay says so; a list of addresses works as well as a function
    const open = createPayRelay({ signer: relaySigner, splitter: splitter.target, token: token.target, minFee: "1" });
    expect((await open.info()).scope).to.equal("anyone");
    const listed = createPayRelay({ signer: relaySigner, splitter: splitter.target, token: token.target, minFee: "1", payees: [shop.address] });
    expect(await codeOf(send.call(null, buyer, project.address, yen(500), W.randomRef()))).to.equal("payee_not_served");
    expect((await listed.info()).scope).to.equal("own_shop");
    expect(() => createPayRelay({ signer: relaySigner, splitter: splitter.target, token: token.target, payees: "all" })).to.throw(/payees/);
  });

  it("the scheduled check: a store that says paid where the chain does not, and a gas wallet running low, are reported", async () => {
    const store = mapStore();
    const seen = [];
    const checkout = shopCheckout({ store, verifyEveryMs: 1, onProblem: (v) => seen.push(v), gasFloor: "1000000" });
    await sleep(50);
    const good = await pay(checkout, { amount: "1200" });
    await checkout.tick();
    expect(seen).to.have.length(0);
    expect((await checkout.api.health()).verify).to.include({ problems: 0 });
    // someone edits the store: an invoice is marked paid with no payment behind it
    const fake = await checkout.createInvoice({ amount: "99999" });
    store.set(fake.id, Object.assign({}, store.get(fake.id), { status: "paid", paidAt: Date.now(), txHash: null }));
    await sleep(5);
    await checkout.tick();
    expect(seen).to.have.length(1);
    expect(seen[0].problems).to.deep.equal([{ invoiceId: fake.id, problem: "paid_in_store_only", reason: "no_tx", txHash: null }]);
    await until(async () => (await checkout.api.events({ type: "shop.problem" })).total === 1);
    const ev = (await checkout.api.events({ type: "shop.problem" })).data[0];
    expect(ev.data.problems[0].invoiceId).to.equal(fake.id);
    expect(ev.data.problems.map((p) => p.invoiceId)).to.not.include(good.id);
    // the same problem again is one event, not one per hour
    await sleep(5);
    await checkout.tick();
    expect((await checkout.api.events({ type: "shop.problem" })).total).to.equal(1);
    // the gas wallet under its floor: health says so, and one notice a day
    const h = await checkout.api.health();
    expect(h.ok).to.equal(false);
    expect(h.gas).to.include({ low: true, floor: "1000000" });
    await until(async () => (await checkout.api.events({ type: "shop.gas_low" })).total === 1);
    expect((await checkout.api.events({ type: "shop.gas_low" })).data[0].data).to.include({ object: "gas", address: gas.address });
    expect(await checkout.api.metrics()).to.include("yenrail_up 0").and.include("yenrail_gas_low 1").and.include("yenrail_verify_problems 1");
  });
});
