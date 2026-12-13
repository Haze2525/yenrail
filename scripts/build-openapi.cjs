#!/usr/bin/env node
// Writes docs/openapi.json: the shop API (v1) and the public pay routes, as OpenAPI 3.0.
//   node scripts/build-openapi.cjs            write the file
//   node scripts/build-openapi.cjs --check    fail if the file is out of date (run by the tests)
// The words here follow docs/API.md, which stays the reference for behaviour. test/openapi.cjs calls every path in
// this description against a running checkout, so a route cannot be described here and missing there, or the reverse.
const fs = require("node:fs");
const path = require("node:path");

const str = (description, extra = {}) => Object.assign({ type: "string" }, description ? { description } : {}, extra);
const amount = (d) => str((d ? d + " " : "") + "A decimal string in the token's units (\"1200\", \"0.5\"). Never a float.", { example: "1200" });
const time = (d) => str((d ? d + " " : "") + "ISO 8601, UTC.", { format: "date-time", nullable: true });
const address = (d) => str(d, { pattern: "^0x[0-9a-fA-F]{40}$" });
const ref = (name) => ({ $ref: "#/components/schemas/" + name });
const json = (schema, description = "OK") => ({ description, content: { "application/json": { schema } } });
const listOf = (name) => ({ type: "object", properties: { object: str("", { enum: ["list"] }), data: { type: "array", items: ref(name) }, hasMore: { type: "boolean" }, next: str("Pass as startingAfter for the next page.", { nullable: true }), total: { type: "integer" } } });
const q = (name, description, schema = { type: "string" }) => ({ name, in: "query", required: false, description, schema });
const id = (name, description) => ({ name, in: "path", required: true, description, schema: { type: "string" } });
const errors = { 400: { $ref: "#/components/responses/Error" }, 401: { $ref: "#/components/responses/Error" }, 404: { $ref: "#/components/responses/Error" } };
const paging = [q("limit", "1 to 100, default 25.", { type: "integer", minimum: 1, maximum: 100 }), q("startingAfter", "The `next` of the page before.")];
const window_ = [q("from", "ISO 8601, unix seconds or unix milliseconds. Included."), q("to", "Excluded.")];
const idem = { name: "Idempotency-Key", in: "header", required: false, description: "A retry with the same key and body gets the first answer back (for a day), with the header Idempotent-Replayed: true. The same key with another body answers 409 idempotency_mismatch.", schema: { type: "string", maxLength: 255 } };
const op = (summary, o = {}) => Object.assign({ summary, responses: Object.assign({ 200: o.ok || json({ type: "object" }) }, errors) }, o.tags ? { tags: o.tags } : {}, o.parameters ? { parameters: o.parameters } : {}, o.body ? { requestBody: { required: o.bodyRequired !== false, content: { "application/json": { schema: o.body } } } } : {}, o.description ? { description: o.description } : {}, o.public ? { security: [] } : {});
const post = (summary, o = {}) => op(summary, Object.assign({}, o, { parameters: [...(o.parameters || []), idem] }));

const schemas = {
  Error: { type: "object", properties: { error: { type: "object", properties: { code: str("bad_request, bad_amount, bad_json, bad_cursor, unauthorized, read_only, not_found, too_large, too_many_requests, idempotency_mismatch, cancelled, expired, not_paid, already_paid, not_open, in_progress, rejected, tx_used, pending, no_gas_wallet, server_error"), message: str() } } } },
  Payment: {
    type: "object",
    properties: {
      object: str("", { enum: ["payment"] }), id: str("An invoice keeps its id from open to paid. A payment with no invoice has <txHash>-<logIndex>."),
      status: str("", { enum: ["paid", "reserved", "open", "expired", "cancelled"] }), source: str("", { enum: ["invoice", "link", "other"] }),
      amount: amount(), fee: amount(), net: amount(), refunded: amount("What has been sent back."), currency: str("", { example: "JPYC" }),
      orderId: str("Your order number.", { nullable: true }), memo: str(), metadata: { type: "object", nullable: true, additionalProperties: { type: "string" } },
      invoiceId: str("", { nullable: true }), link: { type: "object", nullable: true, properties: { id: str(), memo: str(), createdAt: time() } },
      payer: address("The wallet that paid."), createdAt: time(), reservedAt: time(), paidAt: time(), expiresAt: time(),
      txHash: str("", { nullable: true }), blockNumber: { type: "integer", nullable: true }, ref: str("", { nullable: true }), explorerUrl: str("", { nullable: true }),
    },
  },
  Refund: {
    type: "object",
    properties: {
      object: str("", { enum: ["refund"] }), id: str(), status: str("", { enum: ["open", "refunded", "expired", "cancelled"] }), payment: str("The payment's id."),
      invoiceId: str("", { nullable: true }), orderId: str("", { nullable: true }), amount: amount(), currency: str(), reason: str(),
      from: address("The shop's wallet that sends it."), to: address("The payer."), createdAt: time(), expiresAt: time(), refundedAt: time(), txHash: str("", { nullable: true }), explorerUrl: str("", { nullable: true }),
      sign: { type: "object", nullable: true, description: "While open: the EIP-712 transfer (EIP-3009 TransferWithAuthorization) for the wallet at `from` to sign. signTypedData(domain, types, message).", properties: { domain: { type: "object" }, types: { type: "object" }, primaryType: str(), message: { type: "object" } } },
    },
  },
  Redemption: {
    type: "object",
    description: "A transfer of the shop's JPYC to JPYC EX, which pays the same number of yen into the shop's bank account. JPYC EX redeems only the booked quantity, from the registered wallet, before the deadline.",
    properties: {
      object: str("", { enum: ["redemption"] }), id: str(), status: str("", { enum: ["open", "sent", "expired", "cancelled"] }),
      amount: amount("The booked quantity (whole yen)."), currency: str("", { example: "JPYC" }), yen: amount("The yen JPYC EX pays (1 JPYC = 1 yen)."),
      from: address("The wallet registered at JPYC EX."), to: address("The address JPYC EX showed for the booking."), reference: str("The booking's number, if given."),
      deadline: time(), createdAt: time(), expiresAt: time(), sentAt: time(), txHash: str("", { nullable: true }), explorerUrl: str("", { nullable: true }),
      check: { type: "object", nullable: true, description: "While open: what to compare with the JPYC EX booking before signing.", properties: { to: address(), amount: amount(), from: address(), deadline: time() } },
      sign: { type: "object", nullable: true, description: "While open: the EIP-712 transfer for the registered wallet to sign. It runs out at the deadline.", properties: { domain: { type: "object" }, types: { type: "object" }, primaryType: str(), message: { type: "object" } } },
    },
  },
  Redeemable: {
    type: "object",
    properties: {
      object: str("", { enum: ["redeemable"] }), wallet: address("The wallet registered at JPYC EX."), balance: amount("What it holds."), booked: amount("Prepared and not sent yet."),
      available: amount("What can be booked now (whole yen)."), elsewhere: amount("What waits in the shop's other addresses: move it to the wallet first."), notifyAt: amount(), ready: { type: "boolean" }, service: str(),
    },
  },
  Link: { type: "object", properties: { object: str("", { enum: ["link"] }), id: str(), amount: amount(), currency: str(), memo: str(), url: str(), createdAt: time(), count: { type: "integer" }, total: amount(), lastPaidAt: time() } },
  Customer: { type: "object", properties: { object: str("", { enum: ["customer"] }), id: str(), payer: address(), total: amount(), currency: str(), count: { type: "integer" }, firstPaidAt: time(), lastPaidAt: time(), new: { type: "boolean" } } },
  Event: {
    type: "object",
    properties: {
      object: str("", { enum: ["event"] }), id: str("The same on every delivery of this event: act on each id once."),
      type: str("", { enum: ["payment.paid", "payment.reserved", "payment.refunded", "shop.problem", "shop.gas_low", "redemption.ready", "redemption.sent", "ping"] }), createdAt: time(),
      data: { type: "object", description: "payment.*: the payment (payment.refunded adds `refund`). shop.problem: the verification. shop.gas_low: { address, balance, floor }. redemption.ready: the Redeemable, once a day while it holds notifyAt or more. redemption.sent: the Redemption." },
      deliveries: { type: "array", description: "From GET /v1/events only: what each webhook endpoint answered.", items: { type: "object", properties: { url: str(), status: str("", { enum: ["pending", "ok", "failed"] }), attempts: { type: "integer" }, lastStatus: { type: "integer", nullable: true }, lastError: str("", { nullable: true }), lastAt: time(), nextAt: time() } } },
    },
  },
  Receipt: {
    type: "object",
    properties: {
      object: str("", { enum: ["receipt"] }), id: str(), kind: str("qualified_simplified_invoice when the shop has a registration number and the invoice has a tax rate; else receipt.", { enum: ["qualified_simplified_invoice", "receipt"] }),
      issuer: { type: "object", nullable: true, properties: { name: str(), registrationNumber: str("", { nullable: true }), address: str("", { nullable: true }), contact: str("", { nullable: true }) } },
      date: str("The calendar date in Japan.", { example: "2026-12-12" }), paidAt: time(), total: amount(), currency: str(), orderId: str("", { nullable: true }), memo: str(),
      items: { type: "array", items: { type: "object", properties: { name: str(), amount: amount(), taxRate: { type: "integer", nullable: true }, reduced: { type: "boolean" } } } },
      tax: { type: "array", description: "By rate: the tax-included total and the tax in it, rounded once per rate.", items: { type: "object", properties: { rate: { type: "integer" }, reduced: { type: "boolean" }, total: amount(), tax: amount() } } },
      refunded: amount(), payment: { type: "object", properties: { method: str(), payer: str("", { nullable: true }), txHash: str("", { nullable: true }), explorerUrl: str("", { nullable: true }) } },
    },
  },
  InvoiceInput: {
    type: "object",
    properties: {
      amount: amount("Tax included. May be left out when items are given (it is their sum)."), orderId: str("Your order number (200 characters)."), memo: str("Shown to the buyer (140 characters). Keep names and emails out of it."),
      expiresInMinutes: { type: "integer", minimum: 1, maximum: 43200, default: 1440 }, customer: str("Your id for the buyer: all their invoices are paid to one address of their own (needs payeeKey). Stored as a hash."),
      taxRate: { type: "integer", enum: [10, 8, 0], description: "One consumption-tax rate for the whole amount (Japan)." },
      items: { type: "array", maxItems: 100, items: { type: "object", required: ["name", "amount"], properties: { name: str(), amount: amount(), taxRate: { type: "integer", enum: [10, 8, 0] }, reduced: { type: "boolean", description: "8% is the reduced rate unless false." } } } },
      metadata: { type: "object", description: "Up to 20 keys (40 characters) with string values (500 characters). Returned with the payment.", additionalProperties: { type: "string" } },
    },
  },
  PublicInvoice: { type: "object", description: "What the pay button needs to sign, and nothing else.", properties: { id: str(), amount: amount(), memo: str(), status: str("", { enum: ["open", "reserved", "paid", "cancelled"] }), expiresAt: { type: "integer", description: "Unix milliseconds." }, txHash: str("", { nullable: true }), payee: address(), token: address(), tokenName: str(), tokenVersion: str(), decimals: { type: "integer" }, chainId: { type: "integer" }, symbol: str(), gasless: { type: "boolean" }, reservable: { type: "boolean" }, reservedUntil: { type: "integer", nullable: true }, splitter: str("", { nullable: true }), fee: str("", { nullable: true }), feeRecipient: str("", { nullable: true }) } },
  SignedPayment: { type: "object", required: ["invoiceId", "payer", "validBefore", "sig"], properties: { invoiceId: str(), payer: address(), validBefore: str("Unix seconds, as signed."), sig: { type: "object", required: ["v", "r", "s"], properties: { v: { type: "integer" }, r: str(), s: str() } } } },
  Health: { type: "object", properties: { object: str("", { enum: ["health"] }), ok: { type: "boolean" }, time: time(), version: str(), rpc: { type: "object", properties: { ok: { type: "boolean" }, block: { type: "integer" }, lagSeconds: { type: "integer" }, ms: { type: "integer" }, error: str() } }, gas: { type: "object", nullable: true, properties: { address: address(), balance: str(), floor: str("", { nullable: true }), low: { type: "boolean", nullable: true } } }, store: { type: "object", properties: { ok: { type: "boolean" } } }, webhooks: { type: "object", properties: { endpoints: { type: "integer" }, pending: { type: "integer", nullable: true } } }, verify: { type: "object", nullable: true, properties: { at: time(), checked: { type: "integer" }, problems: { type: "integer" }, fixed: { type: "integer" } } } } },
  Verification: { type: "object", properties: { object: str("", { enum: ["verification"] }), checked: { type: "integer" }, problems: { type: "array", items: { type: "object", properties: { invoiceId: str(), problem: str("", { enum: ["paid_in_store_only", "paid_twice"] }), reason: str(), txHash: str("", { nullable: true }) } } }, fixed: { type: "array", items: str() } } },
};

const P = "Payments";
const paths = {
  // ── the API (a key) ──
  "/v1/shop": { get: op("The shop, its balance, and what is signed and waiting for funds", { tags: ["Shop"] }) },
  "/v1/verify": { get: op("Check the store against the chain", { tags: ["Shop"], ok: json(ref("Verification")), description: "Hand nothing over for an invoice in `problems`. `fixed` lists payments the chain shows that the store had missed; they are marked paid." }) },
  "/v1/health": { get: { summary: "Is this server able to take payments now", tags: ["Operations"], responses: Object.assign({ 200: json(ref("Health")), 503: json(ref("Health"), "A check failed: the node, the gas wallet's floor, the store or the chain's age.") }, errors) } },
  "/v1/metrics": { get: { summary: "The same as Prometheus text", tags: ["Operations"], responses: Object.assign({ 200: { description: "OK", content: { "text/plain": { schema: { type: "string" } } } } }, errors) } },
  "/v1/payments": { get: op("Payments, newest first", { tags: [P], ok: json(Object.assign(listOf("Payment"), { description: "Also `counts`: how many of each status match the other filters." })), parameters: [q("status", "paid, reserved, open, expired, cancelled; several with commas."), q("source", "invoice, link, other; several with commas."), ...window_, q("payer", "An address."), q("orderId", "Your order number, exactly."), q("q", "Words to find in the order number, description, address, transaction, ids and amount."), ...paging, q("format", "csv: every match as CSV with a BOM, no pages.", { type: "string", enum: ["csv"] }), q("tz", "IANA time zone for CSV dates (Asia/Tokyo)."), q("lang", "ja: Japanese CSV headers.", { type: "string", enum: ["en", "ja"] })] }) },
  "/v1/payments/{id}": { get: op("One payment", { tags: [P], ok: json(ref("Payment")), parameters: [id("id", "The payment's id.")] }) },
  "/v1/payments/{id}/receipt": { get: op("The receipt of a paid payment", { tags: [P], ok: json(ref("Receipt")), parameters: [id("id", "The payment's id."), q("format", "html: a page to print or save as PDF.", { type: "string", enum: ["html"] })], description: "Japan: with the shop's registration number and a tax rate on the invoice, it carries the fields of a qualified simplified invoice. 409 not_paid before payment." }) },
  "/v1/invoices": { post: post("Make an invoice", { tags: [P], ok: json(ref("Payment")), body: ref("InvoiceInput") }) },
  "/v1/invoices/{id}/cancel": { post: post("Close an unpaid invoice", { tags: [P], ok: json(ref("Payment")), parameters: [id("id", "The invoice's id.")], description: "409 already_paid for a paid invoice: refund it instead." }) },
  "/v1/summary": { get: op("Totals of paid payments in a window", { tags: [P], parameters: [...window_, q("by", "hour, day, week, month, auto or none.", { type: "string", enum: ["hour", "day", "week", "month", "auto", "none"] }), q("tz", "IANA time zone, default UTC.")] }) },
  "/v1/customers": { get: op("Everyone who paid", { tags: [P], ok: json(listOf("Customer")), parameters: [...window_, q("sort", "total (default), count, last, first.", { type: "string", enum: ["total", "count", "last", "first"] }), ...paging] }) },
  "/v1/links": { get: op("Payment links, with what came through each", { tags: ["Links"], ok: json(listOf("Link")) }), post: post("Make a payment link", { tags: ["Links"], ok: json(ref("Link")), body: { type: "object", required: ["amount"], properties: { amount: amount(), memo: str("120 characters.") } }, description: "Needs walletUrl in the checkout." }) },
  "/v1/refunds": {
    get: op("Refunds, newest first", { tags: ["Refunds"], ok: json(listOf("Refund")), parameters: [q("status", "open, refunded, expired, cancelled; several with commas."), q("payment", "A payment's id."), ...window_, ...paging, q("format", "csv", { type: "string", enum: ["csv"] }), q("tz", "IANA time zone for CSV dates."), q("lang", "ja: Japanese CSV headers.", { type: "string", enum: ["en", "ja"] })] }),
    post: post("Prepare a refund", { tags: ["Refunds"], ok: json(ref("Refund")), body: { type: "object", required: ["payment"], properties: { payment: str("The payment's id."), amount: amount("Default: all that is left of the payment."), reason: str("200 characters."), from: address("The shop's wallet that sends it. Default: the address the payment was paid to.") } }, description: "The server holds no key that can move the shop's money. It prepares a transfer back to the payer the chain recorded, for at most what was paid; the shop's wallet signs `sign` and hands it to /submit, or sends a transfer itself and reports it to /confirm. The fee of the original payment is not returned to the shop." }),
  },
  "/v1/links/{id}": { get: op("One payment link, with what came through it", { tags: ["Links"], ok: json(ref("Link")), parameters: [id("id", "The link's id."),], description: "total counts what reached the shop: a fee to anyone but the shop's own fee recipient, gas wallet or relays is left out." }) },
  "/v1/refunds/{id}": { get: op("One refund", { tags: ["Refunds"], ok: json(ref("Refund")), parameters: [id("id", "The refund's id.")] }) },
  "/v1/refunds/{id}/submit": { post: post("Send a signed refund through the gas wallet", { tags: ["Refunds"], ok: json(ref("Refund")), parameters: [id("id", "The refund's id.")], body: { type: "object", properties: { signature: str("The EIP-712 signature of `sign` by the wallet at `from` (0x…, 65 bytes)."), sig: { type: "object", description: "Or the same as { v, r, s }.", properties: { v: { type: "integer" }, r: str(), s: str() } } } } }) },
  "/v1/refunds/{id}/confirm": { post: post("Report a refund the shop sent itself", { tags: ["Refunds"], ok: json(ref("Refund")), parameters: [id("id", "The refund's id.")], body: { type: "object", required: ["txHash"], properties: { txHash: str("A mined transfer of the refund's amount to the payer. A transaction counts for one refund only.") } } }) },
  "/v1/redeemable": { get: op("What can go back to yen through JPYC EX", { tags: ["Redemption"], ok: json(ref("Redeemable")), description: "With redeem: { wallet } (REDEEM_WALLET). 501 not_supported without it." }) },
  "/v1/redemptions": {
    get: op("Transfers to JPYC EX, newest first", { tags: ["Redemption"], ok: json(listOf("Redemption")), parameters: [q("status", "open, sent, expired, cancelled; several with commas."), ...paging] }),
    post: post("Prepare the transfer a JPYC EX booking asks for", { tags: ["Redemption"], ok: json(ref("Redemption")), body: { type: "object", required: ["to", "amount", "deadline"], properties: { to: address("The address JPYC EX shows after the booking."), amount: amount("The booked quantity, whole yen."), deadline: str("The booking's deadline (ISO time)."), reference: str("The booking's number: the same booking is not prepared twice.") } }, description: "Book the redemption at JPYC EX first. The server holds no key that can move the shop's money: the wallet registered at JPYC EX signs `sign`. 409 short when the wallet cannot send that much now, 409 duplicate for the same booking." }),
  },
  "/v1/redemptions/{id}": { get: op("One transfer to JPYC EX", { tags: ["Redemption"], ok: json(ref("Redemption")), parameters: [id("id", "The redemption's id.")] }) },
  "/v1/redemptions/{id}/submit": { post: post("Send the signed transfer through the gas wallet", { tags: ["Redemption"], ok: json(ref("Redemption")), parameters: [id("id", "The redemption's id.")], body: { type: "object", properties: { signature: str("The EIP-712 signature of `sign` by the registered wallet."), sig: { type: "object", properties: { v: { type: "integer" }, r: str(), s: str() } } } } }) },
  "/v1/redemptions/{id}/confirm": { post: post("Report a transfer the shop sent from the registered wallet itself", { tags: ["Redemption"], ok: json(ref("Redemption")), parameters: [id("id", "The redemption's id.")], body: { type: "object", required: ["txHash"], properties: { txHash: str("A mined transfer of exactly the booked quantity, from the registered wallet, to the booked address, before the deadline. 409 late after the deadline.") } } }) },
  "/v1/redemptions/{id}/cancel": { post: post("Cancel a transfer that was not sent", { tags: ["Redemption"], ok: json(ref("Redemption")), parameters: [id("id", "The redemption's id.")] }) },
  "/v1/refunds/{id}/cancel": { post: post("Cancel a refund that was not sent", { tags: ["Refunds"], ok: json(ref("Refund")), parameters: [id("id", "The refund's id.")] }) },
  "/v1/events": { get: op("Events, newest first", { tags: ["Events"], ok: json(listOf("Event")), parameters: [q("type", "Several with commas."), ...window_, ...paging], description: "Everything sent to webhooks, kept for 90 days. A server that was down reads what it missed here." }) },
  "/v1/events/{id}": { get: op("One event and its deliveries", { tags: ["Events"], ok: json(ref("Event")), parameters: [id("id", "The event's id.")] }) },
  "/v1/events/{id}/resend": { post: post("Send one event again to every endpoint", { tags: ["Events"], ok: json(ref("Event")), parameters: [id("id", "The event's id.")] }) },
  "/v1/webhooks/test": { post: post("Send a ping to every webhook endpoint", { tags: ["Events"], bodyRequired: false }) },
  // ── the pay routes (no key: the pay button calls them from the buyer's browser) ──
  "/invoice/{id}": { get: op("The invoice as the pay button needs it", { tags: ["Pay button"], public: true, ok: json(ref("PublicInvoice")), parameters: [id("id", "The invoice's id (128 random bits).")] }) },
  "/invoice/{id}/receipt": { get: { summary: "The buyer's receipt page", tags: ["Pay button"], security: [], parameters: [id("id", "The invoice's id.")], responses: { 200: { description: "A page to print (Japanese).", content: { "text/html": { schema: { type: "string" } } } }, 404: { $ref: "#/components/responses/Error" }, 409: { $ref: "#/components/responses/Error" } } } },
  "/submit": { post: op("A signed payment, sent by the shop's gas wallet", { tags: ["Pay button"], public: true, ok: json(ref("PublicInvoice")), body: ref("SignedPayment"), description: "Everything except the signature comes from the invoice: a signature for any other recipient, amount or nonce fails on chain." }) },
  "/reserve": { post: op("A payment signed ahead by a buyer whose tokens have not arrived", { tags: ["Pay button"], public: true, ok: json(ref("PublicInvoice")), body: ref("SignedPayment") }) },
  "/confirm": { post: op("A transaction the buyer sent from their own wallet", { tags: ["Pay button"], public: true, ok: json(ref("PublicInvoice")), body: { type: "object", required: ["invoiceId", "txHash"], properties: { invoiceId: str(), txHash: str() } } }) },
  "/healthz": { get: { summary: "The process is up", tags: ["Operations"], security: [], responses: { 200: json({ type: "object", properties: { ok: { type: "boolean" } } }) } } },
  "/readyz": { get: { summary: "The node answers: ready to take payments", tags: ["Operations"], security: [], responses: { 200: json({ type: "object", properties: { ok: { type: "boolean" } } }), 503: json({ type: "object", properties: { ok: { type: "boolean" } } }, "Not ready") } } },
};

function build() {
  return {
    openapi: "3.0.3",
    info: {
      title: "yenrail shop API", version: "1." + require("../package.json").version,
      description: "Non-custodial payments in JPYC (and other EIP-3009 tokens): the buyer's tokens move on chain straight to the shop's wallet. This server keeps order data, sends the buyer's signed transfer, and reads the chain; it holds no key that can move anyone's money. Paths are under wherever the checkout handler is mounted (for `yenrail serve`: /pay). Reference: docs/API.md.",
      license: { name: "Apache-2.0" },
    },
    servers: [{ url: "https://pay.example/pay", description: "Where you mounted checkout.handler" }],
    security: [{ bearer: [] }],
    tags: ["Payments", "Refunds", "Redemption", "Links", "Events", "Shop", "Operations", "Pay button"].map((name) => ({ name })),
    paths,
    components: {
      securitySchemes: { bearer: { type: "http", scheme: "bearer", description: "apiKey (everything), readKey (every GET; a POST answers 403 read_only) or registerKey (payment links only: POST /v1/links, GET /v1/links and /v1/links/{id}; anything else answers 403 register_only)." } },
      responses: { Error: json(ref("Error"), "An error: { error: { code, message } }") },
      schemas,
    },
  };
}

if (require.main === module) {
  const file = path.join(__dirname, "..", "docs", "openapi.json");
  const text = JSON.stringify(build(), null, 2) + "\n";
  if (process.argv.includes("--check")) {
    if (!fs.existsSync(file) || fs.readFileSync(file, "utf8").replace(/\r\n/g, "\n") !== text) {
      console.error("docs/openapi.json is out of date: node scripts/build-openapi.cjs");
      process.exit(1);
    }
  } else {
    fs.writeFileSync(file, text);
    console.log("wrote", path.relative(process.cwd(), file));
  }
}

module.exports = { build };
