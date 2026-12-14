// The shop's API, version 1: what the seller can read and do with a key, over HTTP or from Node.
// checkout.cjs gathers the payments (the chain plus its store) and routes <mount>/v1/* here. The dashboard in
// dashboard/ is one client of this API; anyone can write another. The reference is docs/API.md.
//
// Everything here is a pure function of the payments it is given, so it is tested without a chain.
"use strict";
const crypto = require("node:crypto");
const { ethers } = require("ethers");

class ApiError extends Error {
  constructor(code, message, status) {
    super(message);
    this.code = code;
    this.status = status || 400;
  }
}

const STATUSES = ["paid", "reserved", "open", "expired", "cancelled"];
const REFUND_STATUSES = ["open", "refunded", "expired", "cancelled"];
const SOURCES = ["invoice", "link", "other"];
const BUCKETS = ["hour", "day", "week", "month"];
const MAX_BUCKETS = 1000;

// ───────── Values ─────────
const units = (v, decimals) => {
  const s = ethers.formatUnits(v, decimals);
  return s.endsWith(".0") ? s.slice(0, -2) : s;
};
const iso = (t) => (t ? new Date(t).toISOString() : null);
const at = (r) => r.paidAt || r.reservedAt || r.createdAt || 0;

/** A time given as ISO 8601, unix seconds or unix milliseconds. */
function time(v, name) {
  if (v == null || v === "") return null;
  let t;
  if (typeof v === "number" || /^\d+$/.test(String(v))) {
    t = Number(v);
    if (t < 1e11) t *= 1000; // seconds: 1e11 ms is 1973, 1e11 s is the year 5138
  } else {
    t = Date.parse(String(v));
  }
  if (!Number.isFinite(t)) throw new ApiError("bad_request", `${name} must be a time (ISO 8601, or unix seconds or milliseconds)`);
  return t;
}
function oneOf(v, allowed, name) {
  if (v == null || v === "") return null;
  const list = String(v).split(",").map((s) => s.trim()).filter(Boolean);
  for (const x of list) if (!allowed.includes(x)) throw new ApiError("bad_request", `${name} must be one of ${allowed.join(", ")}`);
  return list;
}

// ───────── Time zones ─────────
// Days, weeks and months start at midnight where the seller is, not in UTC: buckets are cut by the wall clock of tz.
const zoneFormats = new Map();
function zoneFormat(tz) {
  if (!zoneFormats.has(tz)) {
    let f;
    try {
      f = new Intl.DateTimeFormat("en-US", { timeZone: tz, hourCycle: "h23", weekday: "short", year: "numeric", month: "numeric", day: "numeric", hour: "numeric", minute: "numeric", second: "numeric" });
    } catch (e) {
      throw new ApiError("bad_request", `Unknown time zone: ${tz} (use an IANA name such as Asia/Tokyo)`);
    }
    zoneFormats.set(tz, f); // only valid names get here, and there are a few hundred of them
  }
  return zoneFormats.get(tz);
}
const WEEKDAY = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };
/** The wall clock in tz at the instant t. */
function wall(tz, t) {
  const p = {};
  for (const x of zoneFormat(tz).formatToParts(new Date(t))) p[x.type] = x.value;
  return { y: +p.year, m: +p.month - 1, d: +p.day, h: +p.hour % 24, mi: +p.minute, s: +p.second, dow: WEEKDAY[p.weekday] };
}
const zoneOffset = (tz, t) => {
  const w = wall(tz, t);
  return Date.UTC(w.y, w.m, w.d, w.h, w.mi, w.s) - Math.floor(t / 1000) * 1000;
};
/** The instant the wall clock in tz shows y-m-d h:00. Date.UTC carries a day or month past the end. */
function instant(tz, y, m, d, h = 0) {
  const g = Date.UTC(y, m, d, h);
  const t = g - zoneOffset(tz, g);
  return g - zoneOffset(tz, t); // once more, for a day when the clocks change
}
function bucketStart(tz, t, by) {
  const w = wall(tz, t);
  if (by === "hour") return instant(tz, w.y, w.m, w.d, w.h);
  if (by === "day") return instant(tz, w.y, w.m, w.d);
  if (by === "week") return instant(tz, w.y, w.m, w.d - ((w.dow + 6) % 7)); // weeks start on Monday
  return instant(tz, w.y, w.m, 1);
}
function bucketEnd(tz, start, by) {
  if (by === "hour") return start + 3600000;
  const w = wall(tz, start);
  if (by === "day") return instant(tz, w.y, w.m, w.d + 1);
  if (by === "week") return instant(tz, w.y, w.m, w.d + 7);
  return instant(tz, w.y, w.m + 1, 1);
}
const autoBucket = (span) => (span <= 2 * 86400000 ? "hour" : span <= 92 * 86400000 ? "day" : span <= 3 * 366 * 86400000 ? "week" : "month");

// ───────── Objects ─────────
/** A payment as the API gives it. Amounts are decimal strings in the token's units ("1200", "0.5"); times are ISO 8601. */
function presentPayment(r, shop) {
  const u = (v) => units(v, shop.decimals);
  return {
    object: "payment", id: r.id, status: r.status, source: r.source,
    amount: u(r.amount), fee: u(r.fee), net: u(r.amount - r.fee), refunded: u(r.refunded || 0n), currency: shop.symbol,
    orderId: r.orderId ?? null, memo: r.memo || "", metadata: r.metadata || null, invoiceId: r.invoiceId || null,
    link: r.link ? { id: r.link.id, memo: r.link.memo || "", createdAt: iso(r.link.createdAt) } : null,
    payer: r.payer || null,
    createdAt: iso(r.createdAt), reservedAt: iso(r.reservedAt), paidAt: iso(r.paidAt), expiresAt: iso(r.expiresAt),
    txHash: r.txHash || null, blockNumber: r.blockNumber ?? null, ref: r.ref || null,
    explorerUrl: shop.explorer && r.txHash ? shop.explorer + r.txHash : null,
  };
}

function presentLink(l, rows, shop) {
  let count = 0;
  let total = 0n;
  let lastPaidAt = 0;
  for (const r of rows) {
    if (r.status !== "paid" || !r.link || r.link.id !== l.id) continue;
    count++;
    total += r.amount;
    lastPaidAt = Math.max(lastPaidAt, r.paidAt || 0);
  }
  return { object: "link", id: l.id, amount: units(l.amount, shop.decimals), currency: shop.symbol, memo: l.memo || "", url: l.url, createdAt: iso(l.createdAt), count, total: units(total, shop.decimals), lastPaidAt: iso(lastPaidAt) };
}

// ───────── Lists ─────────
function page(items, q, idOf) {
  const limit = q.limit == null || q.limit === "" ? 25 : Number(q.limit);
  if (!Number.isInteger(limit) || limit < 1 || limit > 100) throw new ApiError("bad_request", "limit must be a whole number from 1 to 100");
  let start = 0;
  if (q.startingAfter) {
    const i = items.findIndex((x) => idOf(x) === String(q.startingAfter));
    if (i < 0) throw new ApiError("bad_cursor", "startingAfter is not in this list (it may have changed status); start again from the top");
    start = i + 1;
  }
  const items2 = items.slice(start, start + limit);
  const hasMore = start + limit < items.length;
  return { items: items2, hasMore, next: hasMore ? idOf(items2[items2.length - 1]) : null };
}

/** Payments narrowed by everything but status. rows are newest first. */
function narrow(rows, q, shop) {
  const from = time(q.from, "from");
  const to = time(q.to, "to");
  const payer = q.payer ? String(q.payer).toLowerCase() : null;
  const sources = oneOf(q.source, SOURCES, "source");
  const words = String(q.q || "").toLowerCase().split(/\s+/).filter(Boolean);
  const orderId = q.orderId == null || q.orderId === "" ? null : String(q.orderId);
  return rows.filter((r) => {
    const t = at(r);
    if (orderId != null && String(r.orderId ?? "") !== orderId) return false;
    if (from != null && t < from) return false;
    if (to != null && t >= to) return false;
    if (payer && (!r.payer || r.payer.toLowerCase() !== payer)) return false;
    if (sources && !sources.includes(r.source)) return false;
    if (words.length) {
      const hay = [r.id, r.memo, r.orderId, r.payer, r.txHash, r.invoiceId, r.link && r.link.id, r.link && r.link.memo, units(r.amount, shop.decimals)].filter((x) => x != null && x !== "").join(" ").toLowerCase();
      if (!words.every((w) => hay.includes(w))) return false;
    }
    return true;
  });
}

/**
 * GET /v1/payments. q: status (paid,reserved,open,expired; commas for several), source (invoice,link,other), from, to,
 * payer, q (words to find), limit (1–100, default 25), startingAfter (the last id of the page before).
 * counts: how many of each status match the other filters (for tabs).
 */
function listPayments(rows, q, shop) {
  const base = narrow(rows, q, shop);
  const statuses = oneOf(q.status, STATUSES, "status");
  const counts = { all: base.length, paid: 0, reserved: 0, open: 0, expired: 0, cancelled: 0 };
  for (const r of base) counts[r.status]++;
  const matched = statuses ? base.filter((r) => statuses.includes(r.status)) : base;
  const p = page(matched, q, (r) => r.id);
  return { object: "list", data: p.items.map((r) => presentPayment(r, shop)), hasMore: p.hasMore, next: p.next, total: matched.length, counts };
}

/**
 * GET /v1/summary. Paid payments only. q: from (default: the day of the first payment), to (default: now, or just after the last payment),
 * by (hour, day, week, month, auto; default none), tz (IANA name, default UTC).
 * newCustomers: payers whose first payment ever falls in the window.
 */
function summary(rows, q, shop) {
  const tz = q.tz || "UTC";
  zoneFormat(tz);
  let by = q.by || null;
  if (by && by !== "auto" && by !== "none" && !BUCKETS.includes(by)) throw new ApiError("bad_request", "by must be one of hour, day, week, month, auto, none");
  if (by === "none") by = null;
  const paid = rows.filter((r) => r.status === "paid" && r.paidAt);
  const firstEver = new Map();
  let firstPaid = null;
  let lastPaid = 0;
  for (const r of paid) {
    if (firstPaid == null || r.paidAt < firstPaid) firstPaid = r.paidAt;
    lastPaid = Math.max(lastPaid, r.paidAt);
    if (!r.payer) continue;
    const k = r.payer.toLowerCase();
    if (!firstEver.has(k) || r.paidAt < firstEver.get(k)) firstEver.set(k, r.paidAt);
  }
  const to = time(q.to, "to") ?? Math.max(Date.now(), lastPaid + 1); // a block's time can run a little ahead of this clock
  let from = time(q.from, "from");
  if (from == null) from = bucketStart(tz, firstPaid ?? to, "day");
  if (to < from) throw new ApiError("bad_request", "to is before from");
  if (by === "auto") by = autoBucket(to - from);

  let gross = 0n;
  let fee = 0n;
  let refunded = 0n;
  let count = 0;
  const payers = new Set();
  const inWindow = paid.filter((r) => r.paidAt >= from && r.paidAt < to);
  for (const r of inWindow) {
    gross += r.amount;
    fee += r.fee;
    refunded += r.refunded || 0n;
    count++;
    if (r.payer) payers.add(r.payer.toLowerCase());
  }
  let newCustomers = 0;
  for (const k of payers) if (firstEver.get(k) >= from) newCustomers++;
  const u = (v) => units(v, shop.decimals);
  const out = {
    object: "summary", from: iso(from), to: iso(to), tz, by: by || "none", currency: shop.symbol,
    gross: u(gross), fee: u(fee), net: u(gross - fee), refunded: u(refunded), count, average: u(count ? gross / BigInt(count) : 0n),
    customers: payers.size, newCustomers,
  };
  if (by) {
    const series = [];
    for (let s = bucketStart(tz, from, by); s < to; ) {
      const e = bucketEnd(tz, s, by);
      series.push({ start: s, end: e, gross: 0n, count: 0 });
      if (series.length > MAX_BUCKETS) throw new ApiError("bad_request", `More than ${MAX_BUCKETS} buckets: use a larger by or a shorter window`);
      s = e;
    }
    for (const r of inWindow) {
      let lo = 0;
      let hi = series.length - 1;
      while (lo < hi) {
        const mid = (lo + hi + 1) >> 1;
        if (series[mid].start <= r.paidAt) lo = mid;
        else hi = mid - 1;
      }
      series[lo].gross += r.amount;
      series[lo].count++;
    }
    out.series = series.map((b) => ({ start: iso(b.start), end: iso(b.end), gross: u(b.gross), count: b.count }));
  }
  return out;
}

/**
 * GET /v1/customers: everyone who paid, with what they paid in the window (from, to). firstPaidAt and lastPaidAt are
 * over all time; new is true when the first payment ever falls in the window. sort: total (default), count, last, first.
 */
function customers(rows, q, shop) {
  const from = time(q.from, "from");
  const to = time(q.to, "to");
  const sort = q.sort || "total";
  if (!["total", "count", "last", "first"].includes(sort)) throw new ApiError("bad_request", "sort must be one of total, count, last, first");
  const m = new Map();
  for (const r of rows) {
    if (r.status !== "paid" || !r.payer) continue;
    const k = r.payer.toLowerCase();
    const c = m.get(k) || { payer: r.payer, total: 0n, count: 0, first: Infinity, last: 0 };
    c.first = Math.min(c.first, r.paidAt);
    c.last = Math.max(c.last, r.paidAt);
    if ((from == null || r.paidAt >= from) && (to == null || r.paidAt < to)) {
      c.total += r.amount;
      c.count++;
    }
    m.set(k, c);
  }
  let list = [...m.values()].filter((c) => c.count > 0);
  const cmp = {
    total: (a, b) => (b.total > a.total ? 1 : b.total < a.total ? -1 : b.last - a.last),
    count: (a, b) => b.count - a.count || b.last - a.last,
    last: (a, b) => b.last - a.last,
    first: (a, b) => b.first - a.first,
  }[sort];
  list.sort(cmp);
  const p = page(list, q, (c) => c.payer);
  return {
    object: "list", hasMore: p.hasMore, next: p.next, total: list.length,
    data: p.items.map((c) => ({ object: "customer", id: c.payer, payer: c.payer, total: units(c.total, shop.decimals), currency: shop.symbol, count: c.count, firstPaidAt: iso(c.first), lastPaidAt: iso(c.last), new: from != null && c.first >= from })),
  };
}

// ───────── CSV ─────────
const CSV = {
  en: {
    cols: ["Date", "Status", "Amount", "Fee", "Net", "Currency", "Description", "Order", "Invoice ID", "Payment link", "Payer", "Transaction", "Block", "Source", "ID"],
    status: { paid: "Paid", reserved: "Awaiting funds", open: "Unpaid", expired: "Expired" },
    source: { invoice: "Invoice", link: "Payment link", other: "Made elsewhere" },
  },
  ja: {
    cols: ["日時", "状態", "金額", "手数料", "受け取った額", "通貨", "説明", "注文番号", "請求 ID", "支払いリンク", "支払った人", "取引", "ブロック", "種類", "ID"],
    status: { paid: "支払い済み", reserved: "入金待ち", open: "未払い", expired: "期限切れ" },
    source: { invoice: "請求", link: "支払いリンク", other: "このサーバーの外で作られた支払い" },
  },
};
const cell = (v) => {
  let s = v == null ? "" : String(v);
  if (/^[=+@\t\r]/.test(s) || (/^-/.test(s) && !/^-?\d+(\.\d+)?$/.test(s))) s = "'" + s; // a cell a spreadsheet would run as a formula
  return /[",\r\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
};
/** GET /v1/payments?format=csv: every payment that matches (no pages), dates in tz, headers in lang (en, ja). With a BOM, for Excel. */
function paymentsCsv(rows, q, shop) {
  const tz = q.tz || "UTC";
  zoneFormat(tz);
  const L = CSV[q.lang === "ja" ? "ja" : "en"];
  const statuses = oneOf(q.status, STATUSES, "status");
  const matched = narrow(rows, q, shop).filter((r) => !statuses || statuses.includes(r.status));
  const pad = (n) => String(n).padStart(2, "0");
  const local = (t) => {
    const w = wall(tz, t);
    return `${w.y}-${pad(w.m + 1)}-${pad(w.d)} ${pad(w.h)}:${pad(w.mi)}:${pad(w.s)}`;
  };
  const u = (v) => units(v, shop.decimals);
  const lines = [L.cols.map(cell).join(",")];
  for (const r of matched) {
    lines.push([local(at(r)), L.status[r.status], u(r.amount), u(r.fee), u(r.amount - r.fee), shop.symbol, r.memo, r.orderId, r.invoiceId, r.link && r.link.id, r.payer, r.txHash, r.blockNumber, L.source[r.source], r.id].map(cell).join(","));
  }
  return "﻿" + lines.join("\r\n") + "\r\n";
}

// ───────── Refunds ─────────
/** A refund as the API gives it. sign (while open): the EIP-712 transfer the shop's wallet signs to send it. */
function presentRefund(f, shop) {
  return {
    object: "refund", id: f.id, status: f.status, payment: f.paymentId, invoiceId: f.invoiceId || null, orderId: f.orderId ?? null,
    amount: f.amount, currency: shop.symbol, reason: f.reason || "", from: f.from, to: f.to,
    createdAt: iso(f.createdAt), expiresAt: iso(f.expiresAt), refundedAt: iso(f.refundedAt),
    txHash: f.txHash || null, explorerUrl: shop.explorer && f.txHash ? shop.explorer + f.txHash : null,
    sending: f.status === "open" && f.sentTx ? f.sentTx : null, // sent by the server, not yet read back from the chain
    sign: f.sign || null,
  };
}
const refundAt = (f) => f.refundedAt || f.createdAt || 0;
function narrowRefunds(recs, q) {
  const from = time(q.from, "from");
  const to = time(q.to, "to");
  const statuses = oneOf(q.status, REFUND_STATUSES, "status");
  const payment = q.payment == null || q.payment === "" ? null : String(q.payment);
  return recs
    .filter((f) => (!statuses || statuses.includes(f.status)) && (payment == null || f.paymentId === payment) && (from == null || refundAt(f) >= from) && (to == null || refundAt(f) < to))
    .sort((a, b) => refundAt(b) - refundAt(a) || (a.id < b.id ? 1 : -1));
}
/** GET /v1/refunds, newest first. q: status (open,refunded,expired,cancelled), payment (a payment id), from, to, limit, startingAfter. */
function listRefunds(recs, q, shop) {
  const matched = narrowRefunds(recs, q);
  const p = page(matched, q, (f) => f.id);
  return { object: "list", data: p.items.map((f) => presentRefund(f, shop)), hasMore: p.hasMore, next: p.next, total: matched.length };
}
// Transfers to JPYC EX for yen (checkout.createRedemption). Never payments: the shop's own JPYC going back to the issuer.
const REDEMPTION_STATUSES = ["open", "sent", "expired", "cancelled"];
function presentRedemption(f, shop) {
  return {
    object: "redemption", id: f.id, status: f.status, amount: f.amount, currency: shop.symbol, yen: f.amount,
    from: f.from, to: f.to, reference: f.reference || "", deadline: iso(f.deadline),
    createdAt: iso(f.createdAt), expiresAt: iso(f.expiresAt), sentAt: iso(f.sentAt),
    txHash: f.txHash || null, explorerUrl: shop.explorer && f.txHash ? shop.explorer + f.txHash : null,
    sending: f.status === "open" && f.sentTx ? f.sentTx : null, // sent by the server, not yet read back from the chain
    // what to check against the JPYC EX booking before signing, one line each
    check: f.status === "open" ? { to: f.to, amount: f.amount, from: f.from, deadline: iso(f.deadline) } : null,
    sign: f.sign || null,
  };
}
/** GET /v1/redemptions, newest first. q: status (open,sent,expired,cancelled), limit, startingAfter. */
function listRedemptions(recs, q, shop) {
  const statuses = oneOf(q.status, REDEMPTION_STATUSES, "status");
  const at = (f) => f.sentAt || f.createdAt || 0;
  const matched = recs.filter((f) => !statuses || statuses.includes(f.status)).sort((a, b) => at(b) - at(a) || (a.id < b.id ? 1 : -1));
  const p = page(matched, q, (f) => f.id);
  return { object: "list", data: p.items.map((f) => presentRedemption(f, shop)), hasMore: p.hasMore, next: p.next, total: matched.length };
}
const REFUND_CSV = {
  en: { cols: ["Date", "Status", "Amount", "Currency", "Payment", "Order", "Reason", "From", "To", "Transaction", "ID"], status: { open: "Waiting for the shop's signature", refunded: "Refunded", expired: "Expired", cancelled: "Cancelled" } },
  ja: { cols: ["日時", "状態", "金額", "通貨", "支払い", "注文番号", "理由", "返金元", "返金先", "取引", "ID"], status: { open: "署名待ち", refunded: "返金済み", expired: "期限切れ", cancelled: "取り消し" } },
};
/** GET /v1/refunds?format=csv: every refund that matches, dates in tz, headers in lang (en, ja). With a BOM, for Excel. */
function refundsCsv(recs, q, shop) {
  const tz = q.tz || "UTC";
  zoneFormat(tz);
  const L = REFUND_CSV[q.lang === "ja" ? "ja" : "en"];
  const pad = (n) => String(n).padStart(2, "0");
  const local = (t) => {
    const w = wall(tz, t);
    return `${w.y}-${pad(w.m + 1)}-${pad(w.d)} ${pad(w.h)}:${pad(w.mi)}:${pad(w.s)}`;
  };
  const lines = [L.cols.map(cell).join(",")];
  for (const f of narrowRefunds(recs, q)) lines.push([local(refundAt(f)), L.status[f.status], f.amount, shop.symbol, f.paymentId, f.orderId, f.reason, f.from, f.to, f.txHash, f.id].map(cell).join(","));
  return "﻿" + lines.join("\r\n") + "\r\n";
}

// ───────── Webhooks ─────────
// Each delivery is a POST of a JSON event with the header
//   Yenrail-Signature: t=<unix seconds>,v1=<hex HMAC-SHA256 of "<t>.<body>" with the endpoint's secret>
// Deliveries are at least once: an event can arrive twice, always with the same id.
/** secret: one secret, or several while a secret is being changed (one v1= per secret, the newest first). */
function signWebhook(body, secret, t = Math.floor(Date.now() / 1000)) {
  const list = (Array.isArray(secret) ? secret : [secret]).filter(Boolean);
  return `t=${t},` + list.map((s) => `v1=${crypto.createHmac("sha256", s).update(`${t}.${body}`).digest("hex")}`).join(",");
}
/**
 * True if body (the raw request body, as received) was signed within toleranceSec by secret, or by any of several
 * secrets (pass [new, old] while you change it).
 */
function verifyWebhook(body, header, secret, toleranceSec = 300) {
  let t = NaN;
  const sigs = [];
  for (const kv of String(header || "").split(",")) {
    const i = kv.indexOf("=");
    if (i <= 0) continue;
    const k = kv.slice(0, i).trim();
    const v = kv.slice(i + 1).trim();
    if (k === "t") t = Number(v);
    else if (k === "v1" && /^[0-9a-f]{64}$/.test(v) && sigs.length < 5) sigs.push(Buffer.from(v, "hex"));
  }
  if (!Number.isInteger(t) || !sigs.length) return false;
  if (Math.abs(Date.now() / 1000 - t) > toleranceSec) return false;
  const text = `${t}.${Buffer.isBuffer(body) ? body.toString("utf8") : String(body)}`;
  let ok = false;
  for (const s of (Array.isArray(secret) ? secret : [secret]).filter(Boolean)) {
    const want = crypto.createHmac("sha256", s).update(text).digest();
    for (const g of sigs) if (crypto.timingSafeEqual(g, want)) ok = true; // every pair is compared: no early exit
  }
  return ok;
}
const eventId = (type, paymentId) => "evt_" + crypto.createHash("sha256").update(`${type}:${paymentId}`).digest("hex").slice(0, 32);

/**
 * Sends events to the shop's endpoints, retrying a failed delivery after each of retryMs (default 10 s, 1 min, 5 min,
 * 30 min, 2 h). Retries live in this process: a restart drops them (the next payment is sent as usual).
 */
function createWebhooks(endpoints, opts = {}) {
  const retryMs = opts.retryMs || [10000, 60000, 300000, 1800000, 7200000];
  const log = opts.log || ((m) => console.error("[webhooks]", m));
  const sent = new Set(); // event ids already handed over in this process
  async function deliver(ep, event, attempt) {
    const body = JSON.stringify(event);
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), opts.timeoutMs || 10000);
    try {
      // a host can refuse an address at the moment of sending (the hosted service: only the public internet)
      if (opts.guard && !(await opts.guard(ep.url))) throw new Error("refused: the address is not on the public internet");
      const r = await fetch(ep.url, { method: "POST", redirect: "manual", signal: ctl.signal, headers: { "content-type": "application/json", "user-agent": "yenrail-webhooks/1", "yenrail-signature": signWebhook(body, ep.previousSecret ? [ep.secret, ep.previousSecret] : ep.secret) }, body });
      if (r.body) r.body.cancel().catch(() => {});
      if (r.status < 200 || r.status > 299) throw new Error(`HTTP ${r.status}`);
      return { url: ep.url, ok: true, status: r.status };
    } catch (e) {
      const reason = e.name === "AbortError" ? "timeout" : e.message;
      if (attempt < retryMs.length) {
        const t = setTimeout(() => deliver(ep, event, attempt + 1), retryMs[attempt]);
        if (t.unref) t.unref();
      } else {
        log(`gave up on ${event.type} ${event.id} to ${ep.url}: ${reason}`);
      }
      return { url: ep.url, ok: false, error: reason };
    } finally {
      clearTimeout(timer);
    }
  }
  return {
    count: endpoints.length,
    /** Send an event once per process (a second call with the same id does nothing). */
    send(event) {
      if (sent.has(event.id)) return Promise.resolve([]);
      sent.add(event.id);
      if (sent.size > 20000) sent.delete(sent.values().next().value);
      return Promise.all(endpoints.map((ep) => deliver(ep, event, 0)));
    },
    /** A ping to every endpoint, without retries; returns what each answered. */
    ping() {
      const event = { object: "event", id: "evt_" + crypto.randomBytes(16).toString("hex"), type: "ping", createdAt: new Date().toISOString(), data: {} };
      return Promise.all(endpoints.map((ep) => deliver(ep, event, retryMs.length)));
    },
  };
}
function checkEndpoints(list) {
  if (list == null) return null;
  if (!Array.isArray(list)) throw new ApiError("bad_config", "webhooks must be a list of { url, secret }");
  return list.map((ep) => {
    let u;
    try {
      u = new URL(ep && ep.url);
    } catch (e) {
      throw new ApiError("bad_config", "Each webhook needs a url");
    }
    if (u.protocol !== "https:" && u.protocol !== "http:") throw new ApiError("bad_config", "A webhook url must be http or https");
    if (typeof ep.secret !== "string" || ep.secret.length < 16) throw new ApiError("bad_config", "Each webhook needs a secret of at least 16 characters");
    if (ep.previousSecret != null && (typeof ep.previousSecret !== "string" || ep.previousSecret.length < 16)) throw new ApiError("bad_config", "previousSecret must be at least 16 characters");
    return { url: u.toString(), secret: ep.secret, previousSecret: ep.previousSecret || null }; // previousSecret: signed with both while you change it
  });
}

module.exports = {
  ApiError, STATUSES, SOURCES,
  presentPayment, presentLink, listPayments, summary, customers, paymentsCsv,
  REFUND_STATUSES, presentRefund, listRefunds, refundsCsv,
  REDEMPTION_STATUSES, presentRedemption, listRedemptions,
  signWebhook, verifyWebhook, eventId, createWebhooks, checkEndpoints,
  time, wall, bucketStart, bucketEnd,
};
