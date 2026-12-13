# The hosted service

`server/hosted.cjs` runs Yenrail for many shops on one server, so a shop needs no server of its own. People sign in with a passkey; every shop is an account with its own wallet, API keys, webhooks and dashboard. An account is either personal (one person, free) or an organization (members with roles, invitations by link, an audit log), and an organization pays per member and 30 days in JPYC, through this same checkout, into the operator's wallet.

The money for a sale still goes from the buyer to the shop's wallet in one transaction, exactly as with a self-hosted checkout. The service never holds a shop's money; what it holds is the shop's settings and its sign-ins.

**The prices are placeholders.** The seat price, the trial and the grace period below are defaults for trying it, not decided prices.

## Run it

```js
const http = require("node:http");
const { createHosted } = require("yenrail/hosted");
const { fileKv } = require("yenrail/kv");

const hosted = createHosted({
  origin: "https://pay.example",                      // where the console is served; passkeys belong to its host name
  chain: { rpcUrl, chainId: 137, token: JPYC, tokenName: "JPY Coin", tokenVersion: "1", decimals: 18, symbol: "JPYC", splitter: SPLITTER },
  gasWallet,                                          // sends every payment; buyers pay no gas
  fee: "1", feeRecipient: OPERATOR_FEE_WALLET,        // per sale, out of what the shop receives
  walletUrl: "https://wallet.example/",               // the passkey wallet: payment links, and how owners pay for their plan
  billing: { payee: OPERATOR_WALLET, seatPrice: "500", trialDays: 14, trialSeats: 5, graceDays: 7 },
  store: fileKv("/var/lib/yenrail/hosted.json"),   // one process only; see "Store" below
});
http.createServer(hosted.handler).listen(8080);       // behind a TLS proxy
hosted.watch(5000);                                   // settles signed-ahead payments, sends webhooks, applies paid plans
```

Locally: `npm run demo:shop` starts it at http://localhost:4176 next to the shop demo, on a throwaway chain. `POST /demo/time {"days": 22}` (with the header `x-yenrail-console: 1`) moves the demo's clock forward, to see a trial end and an organization lapse. `npm run e2e:console` drives the whole story in Chromium with virtual passkeys: sign up, make an organization, invite a member, lapse, pay with the passkey wallet, the member is back.

## What lives where

| Path | What it is |
|---|---|
| `/` | the console: the dashboard template (`dashboard/`) plus `console/console.js` (sign-in, accounts, settings, members, plan, audit log) |
| `/v1/*` | the shop API ([API.md](API.md)) for the account: with a key (`Authorization: Bearer yr_sk_…` or `yr_rk_…`), or from the console with the session cookie and two headers |
| `/s/<account>/…` | the pay button's endpoints for that shop: `Yenrail.checkoutButton('#pay', { endpoint: 'https://pay.example/s/<account>', invoice })`. Open to any site (CORS `*`): they only read and pay invoices |
| `/billing/pay/…` | the same, for the operator's plan invoices |
| `/auth/*`, `/console/*`, `/invites/*` | the console's own calls |

A shop creates invoices with its key (`POST /v1/invoices`), puts the button on its page, and learns of payments from webhooks or the API. Nothing of the shop's runs on the service.

## People and accounts

**Sign-in is a passkey**, made on the console's host name. No password and no email. A person can add passkeys for other devices and remove all but the last. Losing every passkey means losing the sign-in: there is no reset by email. An organization survives that as long as it has another owner.

**Roles** in an organization:

| | owner | admin | viewer |
|---|---|---|---|
| see payments, customers, links | yes | yes | yes |
| make payment links, invoices | yes | yes | no |
| API keys, webhooks, invitations, the audit log | yes | yes | no |
| remove members | any | admins and viewers | no |
| change roles, the plan, the receiving wallet | yes | no | no |

There is always at least one owner. Anyone can leave, except the last owner.

**Invitations** are links (`/#invite=…`), made by an owner or admin for one role. A link works once, for 7 days, and only while the organization has a free seat and is in its trial or paid. The person who opens it signs in or signs up, sees the organization and the role, and joins.

**The audit log** keeps who did what: the account made and renamed, the wallet changed, keys and webhooks added and removed, invitations, joins, role changes, removals, plan invoices and plan payments. Owners and admins see the last 100.

## The plan

A personal account is free. An organization pays `seatPrice` per seat per 30 days (a month of a plan is 30 days, so a monthly price is exact).

- **Trial**: a new organization has `trialDays` with `trialSeats` seats, free.
- **Paying**: an owner picks seats and a period (30 or 360 days, or only the seats for the time already paid), sees the price, and pays from the passkey wallet. The plan invoice is paid by a signed transfer straight to `billing.payee`, with no fee; it is checked on chain like any other invoice. An owner who has no JPYC yet can sign ahead; the plan starts when the tokens arrive.
- **Prorated to the millisecond**: the new plan runs from now (or from the end of a trial: trial time is never charged), and time already paid is taken off. `cost = price / 30 days × (seats × (until − from) − credit)`, rounded up to a whole unit. Two payments priced against the same plan both count: the second is added as more time at the current seats. `reconcile()` (run by `watch`) applies paid plan invoices the server missed, from the chain.
- **Grace**: after the paid time ends, everything keeps working for `graceDays`.
- **Lapsed**: after that, members other than the first owner (the one who has been owner longest) cannot sign in to the organization, and no one can be invited. The first owner can still sign in and pay, and the moment a payment lands everyone is back. **The shop itself does not stop**: buyers can pay, invoices and links work, API keys and webhooks work. A lapsed plan never costs a shop a sale.

## The shop's wallet

Payments go straight to the account's wallet. Only an owner can change it, and only after confirming with a passkey in the last 5 minutes. The earlier wallets are kept, so their sales stay in the lists and the totals; members see a notice for 7 days with who changed it. Unpaid invoices made before the change name the old wallet and can no longer be paid; make them again.

**An address per order, from the seller's own key.** An owner can set the account's xpub (Settings, "An address per order"; `POST /console/account/payee-key`, after a fresh passkey). Each invoice is then paid to an address of its own derived from that key, or one address per buyer when the shop passes `customer` to `POST /v1/invoices`. Every seller on the server has their own key, so each seller's money is reachable only from their own recovery phrase. A changed key keeps the earlier key's sales in the lists and the balance; an empty key goes back to the one wallet. The audit log records the change (not the key). See docs/PRIVACY.md.

## Security

- A person can delete their own user (You, "Delete your user"), after a fresh passkey: name, passkeys and sessions go; the audit log keeps ids only, so it then names no one. The last owner of an account must make someone else owner first. Expired sessions and invitation tokens are swept every 10 minutes.
- Sign-in and invitation attempts are limited per client (`rateLimit`, default 120 a minute; `trustProxy: true` behind a reverse proxy). The session cookie is HttpOnly and SameSite=Strict.

- **Passkeys** are checked on the server with no library (`server/webauthn.cjs`): the challenge (one use, 5 minutes), the origin, the host name's hash, user verification (required), the signature (ES256, EdDSA, RS256) and the counter, which must move forward. Cross-origin requests are refused.
- **Sessions** are a random cookie (`yr_session`: HttpOnly, SameSite=Lax, Secure on https). The store keeps only its SHA-256. A session lasts 30 days from its last use; signing out deletes it.
- **Other sites cannot act for a signed-in person**: every console call, and every API call made with the cookie, must carry `x-yenrail-console: 1`, a header a page on another site cannot add without asking first (and the server answers no such request). The account is named in `x-yenrail-account`, and the person's role in it is checked on every call.
- **Keys and webhook secrets** are shown once. The store keeps a key's SHA-256, not the key.
- **The console page** runs under a content policy with a fresh nonce on every load (`default-src 'none'`, scripts and styles by nonce only, `connect-src 'self'`, no framing).
- **Webhooks** may only go to https addresses whose names resolve to public addresses: this machine, private networks, link-local and cloud metadata addresses are refused when a webhook is added and checked again on each send. A name that resolves to a public address when checked and to a private one when sent (DNS rebinding) is not caught by this; in production send webhooks through an egress proxy that refuses private addresses. `allowPrivateWebhooks` turns the check off, for a demo on one machine only.

## Store

`store` is anything with `get(key)`, `set(key, value)`, `del(key)` and `list(prefix)`. `server/kv.cjs` has `memoryKv()` (gone on restart) and `fileKv(path)` (one JSON file, written atomically, for one process). For more than one process or a real service, back it with a database that has those four calls.

## Known limits

- **One process.** Passkey ceremonies in progress and webhook deliveries waiting for a retry are kept in memory; a restart drops them (a person starts the sign-in again; a delivery that was waiting is not sent, though the payment is in the API, and blocks not yet looked at are caught up).
- **No rate limits.** Put the service behind a proxy that limits sign-ups and sign-ins per address.
- **Each shop reads the chain on its own**: `watch` scans the logs once per account. Fine for tens of shops; for many more, one shared scan of the splitter's `Paid` events is the next step.
- **No recovery without a passkey.** There is no email; a person who loses every passkey loses the sign-in.
- **No receipts or tax invoices** are issued for plan payments; an operator who needs them issues them itself. (Each shop's own checkout can issue receipts to its buyers: docs/API.md, Receipts.)
- Running this for others is a business of the operator's: check what selling seats, holding sign-ins and sending webhooks for shops means where you operate. See [LEGAL.md](LEGAL.md).
