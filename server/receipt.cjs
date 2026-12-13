// Receipts for Japan: the fields of a qualified simplified invoice (適格簡易請求書) under the consumption-tax invoice
// system, made from a paid invoice. Pure functions: no chain, no store.
//
// What the shop gives:
//   createCheckout({ issuer: { name: "株式会社 例", registrationNumber: "T1234567890123" }, taxRounding: "floor" })
//   checkout.createInvoice({ amount: "1200", taxRate: 10 })                              // one rate for the whole amount
//   checkout.createInvoice({ items: [{ name: "本", amount: "1100", taxRate: 10 }, { name: "弁当", amount: "540", taxRate: 8 }] })
//
// Amounts are tax-included, in the token's units. This is meant for a token worth one yen (JPYC): the tax is rounded
// to a whole unit, once per rate per receipt, as the invoice system asks. Without a registration number the page is
// a plain receipt (領収書) and makes no claim to be a qualified invoice.
//
// This file shapes data. Whether a receipt meets the law for a given sale is for the shop and its tax accountant.
"use strict";
const { ethers } = require("ethers");

class ReceiptError extends Error {
  constructor(code, message, status) {
    super(message);
    this.name = "ReceiptError";
    this.code = code;
    this.status = status || 400;
  }
}

const RATES = [10, 8, 0];
const ROUNDINGS = ["floor", "round", "ceil"];
const human = (v, decimals) => {
  const s = ethers.formatUnits(v, decimals);
  return s.endsWith(".0") ? s.slice(0, -2) : s;
};

/** The issuer as given to createCheckout, checked. Returns null when there is none. */
function checkIssuer(issuer) {
  if (issuer == null) return null;
  const name = String(issuer.name || "").trim();
  if (!name || name.length > 120) throw new ReceiptError("bad_config", "issuer.name is required (120 characters at most)");
  const reg = issuer.registrationNumber == null || issuer.registrationNumber === "" ? null : String(issuer.registrationNumber).trim();
  if (reg && !/^T\d{13}$/.test(reg)) throw new ReceiptError("bad_config", "issuer.registrationNumber must be T and 13 digits (the qualified invoice issuer number)");
  const short = (v, n) => (v == null ? null : String(v).slice(0, n));
  return { name, registrationNumber: reg, address: short(issuer.address, 200), contact: short(issuer.contact, 200) };
}

/** The tax in a tax-included total at a rate, rounded to a whole unit of the token. */
function taxIn(total, rate, decimals, rounding = "floor") {
  if (!rate) return 0n;
  const unit = 10n ** BigInt(decimals);
  const num = total * BigInt(rate);
  const den = BigInt(100 + rate) * unit;
  let q = num / den;
  const rem = num % den;
  if (rounding === "ceil" && rem > 0n) q += 1n;
  if (rounding === "round" && rem * 2n >= den) q += 1n;
  return q * unit;
}

/**
 * What an invoice keeps about tax. input: { amount?, taxRate?, reduced?, items?: [{ name, amount, taxRate, reduced? }] }.
 * Returns { total (raw), tax: null | { items, rounding } }. With items, amount may be left out (it is their sum); if
 * given, it must equal their sum.
 */
function taxOf(input, decimals, rounding = "floor") {
  if (!ROUNDINGS.includes(rounding)) throw new ReceiptError("bad_config", "taxRounding must be floor, round or ceil");
  const rateOf = (v, reduced) => {
    const rate = Number(v);
    if (!RATES.includes(rate)) throw new ReceiptError("bad_request", "taxRate must be 10, 8 or 0");
    return { rate, reduced: rate === 8 ? reduced !== false : false }; // 8% is the reduced rate unless the shop says otherwise
  };
  const parse = (s) => {
    let raw;
    try {
      raw = ethers.parseUnits(String(s), decimals);
    } catch (e) {
      throw new ReceiptError("bad_amount", "Malformed amount");
    }
    if (raw <= 0n) throw new ReceiptError("bad_amount", "The amount must be positive");
    return raw;
  };
  if (input.items != null) {
    if (!Array.isArray(input.items) || !input.items.length || input.items.length > 100) throw new ReceiptError("bad_request", "items must be a list of 1 to 100 lines");
    let sum = 0n;
    const items = input.items.map((it) => {
      const raw = parse(it && it.amount);
      sum += raw;
      const name = String((it && it.name) || "").trim().slice(0, 120);
      if (!name) throw new ReceiptError("bad_request", "Each item needs a name");
      return Object.assign({ name, amount: human(raw, decimals) }, rateOf(it.taxRate ?? input.taxRate ?? 10, it.reduced));
    });
    if (input.amount != null && parse(input.amount) !== sum) throw new ReceiptError("bad_amount", "amount must equal the sum of the items");
    return { total: sum, tax: { items, rounding } };
  }
  const total = parse(input.amount);
  if (input.taxRate == null) return { total, tax: null };
  return { total, tax: { items: [Object.assign({ name: "", amount: human(total, decimals) }, rateOf(input.taxRate, input.reduced))], rounding } };
}

/** Totals by rate: [{ rate, reduced, total, tax }] as decimal strings. */
function taxLines(tax, decimals) {
  if (!tax) return [];
  const by = new Map();
  for (const it of tax.items) {
    const k = `${it.rate}|${it.reduced ? 1 : 0}`;
    const g = by.get(k) || { rate: it.rate, reduced: !!it.reduced, total: 0n };
    g.total += ethers.parseUnits(it.amount, decimals);
    by.set(k, g);
  }
  return [...by.values()].sort((a, b) => b.rate - a.rate || Number(a.reduced) - Number(b.reduced)).map((g) => ({ rate: g.rate, reduced: g.reduced, total: human(g.total, decimals), tax: human(taxIn(g.total, g.rate, decimals, tax.rounding), decimals) }));
}

const pad = (n) => String(n).padStart(2, "0");
/** The calendar date in Japan of an instant. */
function dateInJapan(t) {
  const d = new Date(t + 9 * 3600000);
  return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}`;
}

/**
 * The receipt of a paid invoice.
 * @param {object} inv the invoice as the store keeps it (status "paid")
 * @param {{issuer:object|null, symbol:string, decimals:number, chainName?:string, explorer?:string|null, refunded?:string}} shop
 */
function receiptOf(inv, shop) {
  if (!inv || inv.status !== "paid") throw new ReceiptError("not_paid", "A receipt is made once the invoice is paid", 409);
  const lines = taxLines(inv.tax, shop.decimals);
  const qualified = !!(shop.issuer && shop.issuer.registrationNumber && lines.length);
  return {
    object: "receipt", id: inv.id, kind: qualified ? "qualified_simplified_invoice" : "receipt",
    issuer: shop.issuer || null,
    date: dateInJapan(inv.paidAt), paidAt: new Date(inv.paidAt).toISOString(),
    total: inv.amount, currency: shop.symbol, orderId: inv.orderId ?? null, memo: inv.memo || "",
    items: inv.tax ? inv.tax.items.map((it) => ({ name: it.name || inv.memo || "", amount: it.amount, taxRate: it.rate, reduced: !!it.reduced })) : [{ name: inv.memo || "", amount: inv.amount, taxRate: null, reduced: false }],
    tax: lines,
    refunded: shop.refunded || "0",
    payment: { method: `${shop.symbol}${shop.chainName ? ` (${shop.chainName})` : ""}`, payer: inv.payer || null, txHash: inv.txHash || null, explorerUrl: shop.explorer && inv.txHash ? shop.explorer + inv.txHash : null },
  };
}

const esc = (s) => String(s == null ? "" : s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
const money = (s) => {
  const [i, f] = String(s).split(".");
  return i.replace(/\B(?=(\d{3})+(?!\d))/g, ",") + (f ? "." + f : "");
};

/** The receipt as a page to print or save as PDF (Japanese). No script, no outside resource. */
function receiptHtml(r, nonce) {
  const q = r.kind === "qualified_simplified_invoice";
  const unit = r.currency === "JPYC" ? "円" : " " + esc(r.currency);
  const row = (k, v) => `<tr><th>${k}</th><td>${v}</td></tr>`;
  const itemRows = r.items.map((it) => `<tr><td>${esc(it.name) || "（品目なし）"}${it.reduced ? " ※" : ""}</td><td class="n">${it.taxRate == null ? "" : it.taxRate + "%"}</td><td class="n">${money(it.amount)}${unit}</td></tr>`).join("");
  const taxRows = r.tax.map((t) => `<tr><td>${t.rate}% 対象${t.reduced ? "（軽減税率）" : ""}</td><td class="n">${money(t.total)}${unit}</td><td class="n">${money(t.tax)}${unit}</td></tr>`).join("");
  const style = `body{font-family:system-ui,-apple-system,"Hiragino Sans","Noto Sans JP",sans-serif;color:#111;max-width:640px;margin:32px auto;padding:0 20px;line-height:1.7}h1{font-size:22px;letter-spacing:.3em;text-align:center;margin:0 0 4px}.sub{text-align:center;color:#555;font-size:13px;margin-bottom:24px}.total{border-top:2px solid #111;border-bottom:2px solid #111;padding:12px 0;display:flex;justify-content:space-between;align-items:baseline;margin:20px 0}.total strong{font-size:28px}table{width:100%;border-collapse:collapse;font-size:14px;margin:12px 0}th,td{text-align:left;padding:6px 4px;border-bottom:1px solid #ddd;vertical-align:top}th{font-weight:600;white-space:nowrap;width:9em;color:#333}td.n,th.n{text-align:right;white-space:nowrap;width:auto}.mono{font-family:ui-monospace,Menlo,Consolas,monospace;font-size:12px;word-break:break-all}.note{font-size:12px;color:#555;margin-top:20px}@media print{body{margin:0 auto}}`;
  return `<!doctype html><html lang="ja"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex"><title>領収書 ${esc(r.id)}</title><style${nonce ? ` nonce="${esc(nonce)}"` : ""}>${style}</style></head><body>
<h1>領収書</h1><div class="sub">${q ? "適格簡易請求書" : ""}</div>
<div class="total"><span>金額（税込）</span><strong>${money(r.total)}${unit}</strong></div>
<table>${row("取引年月日", esc(r.date))}${row("発行者", r.issuer ? esc(r.issuer.name) : "")}${r.issuer && r.issuer.registrationNumber ? row("登録番号", esc(r.issuer.registrationNumber)) : ""}${r.issuer && r.issuer.address ? row("所在地", esc(r.issuer.address)) : ""}${r.issuer && r.issuer.contact ? row("連絡先", esc(r.issuer.contact)) : ""}${r.orderId != null ? row("注文番号", esc(r.orderId)) : ""}${row("番号", `<span class="mono">${esc(r.id)}</span>`)}</table>
<table><tr><th>内容</th><th class="n">税率</th><th class="n">金額（税込）</th></tr>${itemRows}</table>
${r.tax.length ? `<table><tr><th>税率ごとの合計</th><th class="n">対価の額（税込）</th><th class="n">うち消費税額</th></tr>${taxRows}</table>` : ""}
${r.items.some((it) => it.reduced) ? `<div class="note">※ は軽減税率の対象です。</div>` : ""}
<table>${row("支払方法", esc(r.payment.method))}${r.payment.txHash ? row("取引の記録", `<span class="mono">${esc(r.payment.txHash)}</span>`) : ""}${r.payment.payer ? row("支払元", `<span class="mono">${esc(r.payment.payer)}</span>`) : ""}${r.refunded && r.refunded !== "0" ? row("返金した額", `${money(r.refunded)}${unit}`) : ""}</table>
${r.refunded && r.refunded !== "0" && r.currency === "JPYC" ? `<div class="note">返金は JPYC で、支払元のウォレットに戻ります。円に戻すには、JPYC 社の JPYC EX（https://ex.jpyc.co.jp/）で「償還」を予約し、JPYC EX に登録したウォレットから、予約した数量を期日までに送ってください。円は JPYC EX に登録した銀行口座に振り込まれます。</div>` : ""}
</body></html>`;
}

module.exports = { checkIssuer, taxOf, taxLines, taxIn, receiptOf, receiptHtml, dateInJapan, ReceiptError, RATES };
