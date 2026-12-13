# The shop API (v1)

Everything the seller can see and do, over HTTP with a key. The dashboard that ships in `dashboard/` is one page built
on these calls and nothing else: copy it, change it, or build your own screen, spreadsheet, chat alert or accounting
export on the same calls.

The API is served by the checkout handler (`server/checkout.cjs`) once you give it a key:

```js
const checkout = createCheckout({
  payee, rpcUrl, gasWallet, splitter,
  apiKey: process.env.YENRAIL_API_KEY,       // read and write (at least 16 characters)
  readKey: process.env.YENRAIL_READ_KEY,     // optional: read only (a screen in the shop, an accountant)
  registerKey: process.env.YENRAIL_REGISTER_KEY, // optional: the register on a counter. Payment links only: POST /v1/links, GET /v1/links, GET /v1/links/:id
  relays: [RELAY_ADDRESS],                     // optional: relays whose fee on a payment link is yours to pay (the gas wallet is one already)
  apiOrigins: ["https://my-dashboard.example"], // optional: other sites whose pages may call the API
  webhooks: [{ url: "https://my-shop.example/yenrail-hook", secret: process.env.YENRAIL_HOOK_SECRET }], // optional
  walletUrl: WALLET_URL,                       // optional: lets you make payment links
});
app.use("/pay", checkout.handler);
checkout.watch(); // settles signed-ahead payments, and sends webhooks for payments that did not pass through this server
```

The base URL is wherever you mounted the handler, plus `/v1`: `https://my-shop.example/pay/v1`. The dashboard is at
`/pay/dashboard` (turn it off with `dashboard: false`).

A machine-readable description is in [openapi.json](openapi.json) (OpenAPI 3.0; `npx yenrail openapi` prints it). A test
calls every path in it against a running checkout, so it cannot drift from what is served.

A shop that is not Node runs the checkout as a server of its own and uses these calls over HTTP: `npx yenrail serve`
(settings in `.env.example`, a container in `Dockerfile`), see [OPERATIONS.md](OPERATIONS.md).

The same calls are there from Node, without HTTP: `checkout.api.payments({ status: "paid" })`,
`checkout.api.summary({ by: "day", tz: "Asia/Tokyo" })` and so on, with the same answers.

## Where the data comes from

Paid payments are read from the chain: the splitter's `Paid` events to the shop's address. A payment made through any
page, payment link, wallet or server is in the API, and a lost database loses no sales. The store you give the checkout
adds what the chain does not carry: order numbers, descriptions, invoices not paid yet, payment links. Give the store a
`list()` (all values) for those to show.

## Keys

Send the key in every request:

```
Authorization: Bearer <apiKey or readKey>
```

| Key | Can |
|---|---|
| `apiKey` | everything below |
| `readKey` | every `GET`; a `POST` answers `403 read_only` |

Keep keys on servers and in your own browser. A page anyone can open must not hold a key: build it on your server
instead, or show it only to yourself. Browsers on other sites can read the API only if their origin is in
`apiOrigins`; by default no other site can.

## Retrying safely (Idempotency-Key)

Send `Idempotency-Key: <any string you make, up to 255 characters>` with a `POST`. If the answer is lost (a timeout, a
dropped connection), send the same request again with the same key: it is done once, and the repeat gets the first
answer back with the header `Idempotent-Replayed: true`. Keys are kept for a day. The same key with a different body
answers `409 idempotency_mismatch`. A request that failed is not remembered, so it can be tried again.

```sh
curl -X POST -H "Authorization: Bearer $KEY" -H "Content-Type: application/json" -H "Idempotency-Key: order-1" \
  -d '{"amount":"1200","orderId":"order-1"}' "https://my-shop.example/pay/v1/invoices"
```

## Values

- **Amounts** are decimal strings in the token's units: `"1200"`, `"0.5"`. Never floats.
- **Times** come back as ISO 8601 in UTC (`"2026-12-12T08:53:10.000Z"`). Times you send (`from`, `to`) may be ISO 8601,
  unix seconds or unix milliseconds.
- **Windows** include `from` and exclude `to`.
- **Time zones** (`tz`) are IANA names (`Asia/Tokyo`, `America/New_York`). Days, weeks (from Monday) and months are cut
  at midnight there, including on days when the clocks change.

## Errors

```json
{ "error": { "code": "bad_request", "message": "limit must be a whole number from 1 to 100" } }
```

| Status | Code | When |
|---|---|---|
| 400 | `bad_request`, `bad_amount`, `bad_json`, `bad_cursor` | a parameter is wrong |
| 401 | `unauthorized` | no key, or a wrong one |
| 403 | `read_only` | a `POST` with the read key |
| 404 | `not_found` | no such payment, refund, event or route |
| 409 | `idempotency_mismatch`, `already_paid`, `cancelled`, `not_paid`, `not_open`, `in_progress`, `tx_used`, `pending` | the request does not fit the state of the thing it names |
| 413 | `too_large` | a body over 10 KB |
| 429 | `too_many_requests` | over the rate limit |
| 501 | `not_supported` | the store cannot list (events and refunds need `list()`) |

## Objects

### Payment

```json
{
  "object": "payment",
  "id": "inv_3f0c…",
  "status": "paid",
  "source": "invoice",
  "amount": "1200", "fee": "1", "net": "1199", "refunded": "0", "currency": "JPYC",
  "orderId": "order-1", "memo": "Voice pack (30)", "metadata": { "cart": "c-81" },
  "invoiceId": "inv_3f0c…",
  "link": null,
  "payer": "0xa6CA…fD7A",
  "createdAt": "2026-12-12T08:52:40.000Z", "reservedAt": null, "paidAt": "2026-12-12T08:53:10.000Z", "expiresAt": "2026-12-13T08:52:40.000Z",
  "txHash": "0x57a7…", "blockNumber": 181, "ref": "0x3b06…",
  "explorerUrl": "https://polygonscan.com/tx/0x57a7…"
}
```

| Field | |
|---|---|
| `status` | `paid`, `reserved` (the buyer signed; it is paid by itself when their tokens arrive), `open` (unpaid), `expired`, `cancelled` (closed by the shop before it was paid) |
| `refunded` | what has been sent back to the payer; the status stays `paid` |
| `metadata` | what you gave with the invoice (up to 20 keys with string values) |
| `source` | `invoice` (made by this server), `link` (a payment link), `other` (a payment to the shop this server did not make) |
| `id` | an invoice keeps its id from `open` to `paid`. A payment with no invoice has `<txHash>-<logIndex>` |
| `fee` | for an unpaid invoice, the fee it will pay |
| `link` | `{ id, memo, createdAt }` for a payment through a payment link |
| `explorerUrl` | when the checkout has `explorer` |

### Link

```json
{ "object": "link", "id": "lnk_7e24…", "amount": "3000", "currency": "JPYC", "memo": "One voice line (30 s)",
  "url": "https://wallet.example/#pay?to=0x7099…&amount=3000&memo=…&id=lnk_7e24…",
  "createdAt": "2026-12-01T00:00:00.000Z", "count": 3, "total": "9000", "lastPaidAt": "2026-12-11T05:00:00.000Z" }
```

### Customer

```json
{ "object": "customer", "id": "0xa6CA…", "payer": "0xa6CA…", "total": "4200", "currency": "JPYC", "count": 3,
  "firstPaidAt": "2026-11-20T00:00:00.000Z", "lastPaidAt": "2026-12-11T05:00:00.000Z", "new": false }
```

### Lists

```json
{ "object": "list", "data": [ … ], "hasMore": true, "next": "inv_3f0c…", "total": 125 }
```

Pass `next` as `startingAfter` for the next page. If that item has left the list (it changed status under a status
filter), the call answers `400 bad_cursor`: start again from the top.

## Calls

### `GET /v1/shop`

The shop, its balance, and what is signed and waiting for funds.

```json
{ "object": "shop", "name": "Voice shop", "payee": "0x7099…", "token": "0x…", "currency": "JPYC", "decimals": 18,
  "chainId": 137, "test": false, "fee": "1", "explorer": "https://polygonscan.com/tx/", "links": true, "webhooks": 1,
  "balance": "88581", "waiting": { "amount": "1200", "count": 1 }, "access": "full" }
```

`access` says which key was used (`full` or `read`).

`redeem` is `{ "wallet": "0x…" }` when the shop set `redeem` (the wallet registered at JPYC EX, see "Back to yen"), else `null`.

The dashboard (`<mount>/dashboard`) uses these same calls for refunds and redemptions: it prepares the transfer, and the browser's wallet (`window.ethereum`, or `window.YenrailDashboard.provider`) signs it with `eth_signTypedData_v4` only when it is the sender; otherwise it shows the command and the way to record a transfer sent by hand.

`GET /v1/verify` checks the store against the chain: `{ checked, problems: [{ invoiceId, problem: "paid_in_store_only" | "paid_twice", txHash }], fixed: [invoiceId] }`. `fixed` lists payments the chain shows that the store had missed; they are marked paid. Hand nothing over for an invoice in `problems`.

`POST /v1/invoices` takes `customer` (your id for the buyer) when the shop has `payeeKey`: every invoice for that customer is paid to one address of their own (docs/PRIVACY.md).

With `payeeKey`, `payee` is `null`, `receiving` is `"per_order"`, `balance` sums every address handed out, and `addressesUsed` is how many checkout addresses have been handed out (pass it to `scripts/sweep.cjs --count`). With one wallet, `receiving` is `"one_address"` and `addressesUsed` is `null`.

### `GET /v1/payments`

Newest first.

| Parameter | |
|---|---|
| `status` | `paid`, `reserved`, `open`, `expired`, `cancelled`; several with commas |
| `orderId` | your order number, exactly |
| `source` | `invoice`, `link`, `other`; several with commas |
| `from`, `to` | on the payment's time (paid, else signed, else created) |
| `payer` | an address |
| `q` | words to find in the order number, description, address, transaction, ids and amount |
| `limit` | 1 to 100, default 25 |
| `startingAfter` | the `next` of the page before |
| `format=csv` | every match as CSV, no pages, with a BOM so Excel reads it. Add `tz` for the dates and `lang=ja` for Japanese headers |

The list also has `counts`: how many of each status match the other filters (for tabs).

```sh
curl -H "Authorization: Bearer $KEY" "https://my-shop.example/pay/v1/payments?status=paid&limit=10"
curl -H "Authorization: Bearer $KEY" "https://my-shop.example/pay/v1/payments?format=csv&lang=ja&tz=Asia/Tokyo" -o payments.csv
```

### `GET /v1/payments/:id`

One payment.

### `GET /v1/summary`

Totals of paid payments in a window.

| Parameter | |
|---|---|
| `from` | default: the day of the first payment |
| `to` | default: now |
| `by` | `hour`, `day`, `week`, `month`, `auto` (from the window's length) or none. At most 1000 buckets |
| `tz` | default `UTC` |

```json
{ "object": "summary", "from": "2026-12-11T15:00:00.000Z", "to": "2026-12-12T15:00:00.000Z", "tz": "Asia/Tokyo", "by": "hour",
  "currency": "JPYC", "gross": "7700", "fee": "8", "net": "7692", "count": 8, "average": "962.5",
  "customers": 6, "newCustomers": 2,
  "series": [ { "start": "2026-12-11T15:00:00.000Z", "end": "2026-12-11T16:00:00.000Z", "gross": "0", "count": 0 }, … ] }
```

`newCustomers` counts payers whose first payment ever falls in the window. The first and last buckets can reach outside
the window; only payments inside it are counted.

```sh
curl -H "Authorization: Bearer $KEY" "https://my-shop.example/pay/v1/summary?from=2026-12-11T15:00:00Z&by=hour&tz=Asia/Tokyo"
```

### `GET /v1/customers`

Everyone who paid. `from` and `to` choose the window for `total` and `count`; `firstPaidAt` and `lastPaidAt` are over all
time. `sort`: `total` (default), `count`, `last`, `first`. Pages as above.

### `GET /v1/links`

The payment links, newest first, with what came through each.

### `POST /v1/links`

```sh
curl -X POST -H "Authorization: Bearer $KEY" -H "Content-Type: application/json" \
  -d '{"amount":"3000","memo":"One voice line (30 s)"}' "https://my-shop.example/pay/v1/links"
```

Needs `walletUrl` in the checkout. Answers the link; send its `url` to anyone. They pay with the passkey wallet, and the
payment shows up in the API with `source: "link"`.

### `POST /v1/invoices`

For a shop whose own server is not Node (PHP, Ruby, Python…): it asks the checkout for an invoice and shows the pay
button with the answer's `id`.

```sh
curl -X POST -H "Authorization: Bearer $KEY" -H "Content-Type: application/json" \
  -d '{"amount":"1200","orderId":"order-1","memo":"Voice pack (30)","expiresInMinutes":15}' "https://my-shop.example/pay/v1/invoices"
```

`expiresInMinutes`: 1 to 43200, default 1440. Answers the payment (`status: "open"`).

More fields: `metadata` (up to 20 keys of 40 characters with string values of 500, returned with the payment and in
webhooks); `taxRate` (10, 8 or 0: one consumption-tax rate for the whole amount); `items`
(`[{ "name": "Book", "amount": "1100", "taxRate": 10 }, { "name": "Lunch", "amount": "540", "taxRate": 8 }]`: the
amount may be left out, it is their sum). Amounts are tax-included. See Receipts below.

### `POST /v1/invoices/:id/cancel`

Closes an unpaid invoice: the pay button shows it cancelled and this server sends nothing for it. A paid invoice
answers `409 already_paid`: refund it instead. A buyer who already signed and sends that signature to the chain
themself can still pay it; the chain is the record, so such a payment shows as `paid` and `GET /v1/verify` puts it back.

### Refunds

A refund is the shop's own transfer back to the payer. The server holds no key that can move the shop's money, so it
only prepares the transfer: to the payer the chain recorded, for at most what was paid (counting refunds already sent
and refunds prepared and still open). The shop's wallet signs it.

| Call | |
|---|---|
| `POST /v1/refunds` | `{ "payment": "<payment id>", "amount": "500", "reason": "…", "from": "0x…" }`. `amount` defaults to all that is left; `from` (the shop's wallet that sends it) defaults to the address the payment was paid to. Answers the refund, `status: "open"`, with `sign`: the EIP-712 transfer for the wallet at `from` to sign |
| `POST /v1/refunds/:id/submit` | `{ "signature": "0x…" }` (or `{ "sig": { v, r, s } }`): the gas wallet sends the signed transfer; the shop pays no gas |
| `POST /v1/refunds/:id/confirm` | `{ "txHash": "0x…" }`: the shop sent a transfer of that amount to the payer itself (from any wallet). A transaction counts for one refund only |
| `POST /v1/refunds/:id/cancel` | drops a refund that was not sent |
| `GET /v1/refunds`, `GET /v1/refunds/:id` | `status` (`open`, `refunded`, `expired`, `cancelled`), `payment`, `from`, `to`, pages; `format=csv` with `tz` and `lang=ja` |

```js
const refund = await checkout.api.createRefund({ payment: paymentId, amount: "500", reason: "One line was wrong" });
const signature = await shopWallet.signTypedData(refund.sign.domain, refund.sign.types, refund.sign.message);
await checkout.api.submitRefund(refund.id, { signature });
```

- An open refund lapses after 7 days (`expired`); make a new one.
- The fee of the original payment is not returned to the shop. With an address per order (`payeeKey`) the order's
  address holds the amount less the fee, so a full refund cannot come from it alone: refund what it holds from it and
  the rest from another wallet (`from`), or send one transfer yourself and `confirm` it.
- `scripts/refund.cjs` (`npx yenrail refund`) does all of this on the owner's machine: it finds the key of the address
  that was paid from the recovery phrase, checks what it is about to sign against the refund, signs and submits.
- A refund is told by `payment.refunded`, and shows in the payment's `refunded`, in `GET /v1/summary` (`refunded`) and
  on the receipt.

### Back to yen (JPYC EX)

JPYC Inc. pays yen into the shop's bank account for JPYC at face value through JPYC EX (https://ex.jpyc.co.jp/), under
its own licence. The shop books a redemption there and is shown an address, a quantity and a deadline. JPYC EX redeems
only a transfer of **exactly that quantity, from the wallet registered there, before the deadline**; any other transfer
is not redeemed. These calls prepare that transfer so none of the three can come out wrong. This server never sees the
bank account, never holds yen and never talks to JPYC EX (it has no public API for issuing or redeeming). Turn it on
with `redeem: { wallet }` (`REDEEM_WALLET` in the standalone server); JPYC only.

| Call | |
|---|---|
| `GET /v1/redeemable` | `{ wallet, balance, booked, available, elsewhere, notifyAt, ready }`. `available`: whole yen the wallet can send now, less what is booked. `elsewhere`: what waits in the shop's other addresses (with `payeeKey`): move it to the wallet first (`scripts/sweep.cjs`) |
| `POST /v1/redemptions` | `{ "to": "<address JPYC EX shows>", "amount": "6000", "deadline": "<the booking's deadline>", "reference": "<its number>" }`. Answers the redemption, `status: "open"`, with `check` (the three things to compare with the booking) and `sign` (the transfer for the registered wallet; it runs out at the deadline). 409 `short` when the wallet cannot send that much, 409 `duplicate` for the same booking |
| `POST /v1/redemptions/:id/submit` | `{ "signature": "0x…" }`: the gas wallet sends it |
| `POST /v1/redemptions/:id/confirm` | `{ "txHash": "0x…" }`: the shop sent it from the registered wallet itself. Only a transfer from that wallet, of that quantity, to that address counts; 409 `late` after the deadline |
| `POST /v1/redemptions/:id/cancel` | drops one that was not sent |
| `GET /v1/redemptions`, `GET /v1/redemptions/:id` | `status` (`open`, `sent`, `expired`, `cancelled`), pages |

- `scripts/redeem.cjs` does it on the owner's machine: `--status`, or `--to --amount --deadline` exactly as JPYC EX
  shows them and `--wallet-key`. It refuses to sign when the server's transfer differs from what was typed, or when the
  key is not the registered wallet's.
- Copy the address from the JPYC EX screen itself. `redeem.to` (`REDEEM_TO`) limits it to addresses you have seen there.
- `redemption.ready` is sent once a day while `available` is at least `notifyAt` (default 3000; set it to JPYC EX's
  minimum, which its pre-contract document states). `redemption.sent` when the transfer is on chain. The yen arrive
  from JPYC EX, not from this server; check its history.
- A redemption is not a payment and not income: the shop exchanges its JPYC for the same number of yen (docs/ACCOUNTING.ja.md).

### Receipts

`GET /v1/payments/:id/receipt` answers the receipt of a paid payment as JSON; `?format=html` is a page to print or
save as PDF (Japanese). The buyer opens the same page at `<mount>/invoice/<invoice id>/receipt` (the pay button links
to it with `Yenrail.checkoutButton(el, { receipt: true })`).

For Japan's invoice system, give the shop's details once and a tax rate with each invoice:

```js
createCheckout({ issuer: { name: "Example K.K.", registrationNumber: "T1234567890123", address: "…", contact: "…" }, taxRounding: "floor", … });
```

With a registration number and a tax rate the receipt is a qualified simplified invoice (`kind:
"qualified_simplified_invoice"`): the issuer and number, the date in Japan, the items (the reduced rate marked), and
for each rate the tax-included total and the tax in it, rounded once per rate (`floor`, `round` or `ceil`). Without
them it is a plain receipt and claims nothing. See [ACCOUNTING.ja.md](ACCOUNTING.ja.md).

### Events

`GET /v1/events` lists everything this shop was (or would have been) told, newest first: `type` (commas for several),
`from`, `to`, pages. Each event carries `deliveries`: what every webhook endpoint answered, how many tries, and when
the next try is. `GET /v1/events/:id` is one event; `POST /v1/events/:id/resend` sends it again to every endpoint.
Events are kept for 90 days (`eventKeepDays`). A shop with no webhook endpoint still has its events here, so it can
poll instead.

### Health

| Call | |
|---|---|
| `GET /healthz` (no key) | `{ "ok": true }`: the process is up |
| `GET /readyz` (no key) | 200 when the node answers, else 503. For a load balancer |
| `GET /v1/health` | the node (block, its age), the gas wallet (balance, `low` under `gasFloor`), the store, webhook deliveries still owed, and the last check of the store against the chain. 503 when a check fails |
| `GET /v1/metrics` | the same as Prometheus text (`yenrail_up`, `yenrail_chain_lag_seconds`, `yenrail_gas_balance`, `yenrail_webhooks_pending`, `yenrail_payments_total{result}`, `yenrail_verify_problems`, …) |

While `checkout.watch()` runs, the store is checked against the chain every hour (`verifyEveryMs`); a problem is sent
as a `shop.problem` event and to `onProblem`. A gas wallet under `gasFloor` is sent as `shop.gas_low`, once a day.

### `POST /v1/webhooks/test`

Sends a `ping` to every webhook endpoint now, once, and answers what each said: `{ "data": [{ "url": "…", "ok": true, "status": 200 }] }`.

## Webhooks

Each endpoint gets a `POST` with a JSON event:

```json
{ "object": "event", "id": "evt_8af6…", "type": "payment.paid", "createdAt": "2026-12-12T09:18:42.588Z", "data": { "object": "payment", … } }
```

| Type | When |
|---|---|
| `payment.paid` | a payment to the shop is on chain (any source) or, without a splitter, confirmed by this server |
| `payment.reserved` | a buyer with no tokens yet signed ahead; the payment follows by itself when their tokens arrive |
| `payment.refunded` | a refund reached the payer. `data` is the payment (with `refunded`) and `data.refund` the refund |
| `shop.problem` | the scheduled check found the store and the chain apart. `data` is the verification (`problems`). Hand nothing over for those invoices |
| `shop.gas_low` | the gas wallet is under `gasFloor`. `data`: `{ address, balance, floor }`. Once a day |
| `redemption.ready` | the registered wallet can send `notifyAt` or more to JPYC EX. `data` is `GET /v1/redeemable`. Once a day |
| `redemption.sent` | a transfer to JPYC EX is on chain. `data` is the redemption |
| `ping` | `POST /v1/webhooks/test` |

`createSubscriptions` (server/subscriptions.cjs) sends these to its own `webhooks`, signed the same way. `data` is the subscription as `GET /subscription/:id` shows it (`status`, `amount`, `interval`, `periods`, `collected`, `missed`, `payer`, `payee`, `nextAt`).

| Type | When |
|---|---|
| `subscription.begun` | the buyer's mandate is on chain (the first period's `subscription.collected` follows at once) |
| `subscription.collected` | a period was paid; the event id carries the period, so each period is one event |
| `subscription.missed` | a period's window closed without a payment (no balance or allowance); it is never charged later |
| `subscription.cancelled` | cancelled by the buyer, the shop, or directly on chain |
| `subscription.completed` | the last period's window has closed |

- **Signature.** The header `Yenrail-Signature: t=<unix seconds>,v1=<hex>` is an HMAC-SHA256 of `"<t>.<raw body>"`
  with the endpoint's secret. Check it against the raw body, before parsing:

  ```js
  const { verifyWebhook } = require("yenrail/checkout");
  if (!verifyWebhook(rawBody, req.headers["yenrail-signature"], process.env.YENRAIL_HOOK_SECRET)) return res.status(400).end();
  ```

  `verifyWebhook` refuses a signature older than five minutes. While you change a secret, pass both: `verifyWebhook(rawBody, header, [newSecret, oldSecret])`; the sender signs with both when the endpoint has `previousSecret`. A notice is a hint, not proof: before handing over anything costly, read the payment back with `GET /v1/payments/:id` (docs/KEY_LEAK.md).
- **At least once.** Answer 2xx within 10 seconds. Anything else is retried after 10 s, 1 min, 5 min, 30 min and 2 h
  (`webhookRetryMs` changes this). An event can arrive twice, always with the same `id`: act on each `id` once.
- **When they are sent.** Right after a payment through this server, and on every tick of `checkout.watch()` for
  payments that did not pass through it (payment links, other wallets). The last block sent is kept in the store, so a
  restart sends what was paid while the server was down. The first start sends nothing from before it.
- **Retries survive a restart.** Every event is written to the store before the first try, and each try after it. A
  new process picks up what is still owed (`checkout.watch()` does this). After the last retry a delivery is `failed`:
  read `GET /v1/events` for what you missed, or `POST /v1/events/:id/resend`.
- **Sent once.** An event id that is already in the store is not sent again, across restarts too.

## Examples

- `examples/daily-report.cjs`: yesterday's sales, the busiest hour and the top customers, as text for a chat or an email.
- `examples/webhook-receiver.cjs`: a server that checks the signature and acts once per event.
- `dashboard/`: the full dashboard, on these calls only.
