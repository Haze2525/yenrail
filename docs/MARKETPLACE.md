# Marketplaces: many sellers, one platform

A marketplace takes payments for many sellers and keeps a share. With Yenrail the money never passes through the
platform: each payment goes from the buyer's wallet to the seller's wallet, with the platform's fee taken out in the
same transaction. The platform holds no customer funds at any point, so there is nothing for it to pay out, refund
or reconcile against a balance of its own.

This page is the pattern. The first adopter is a marketplace for voice work, which uses it for three kinds of
payment: buying a finished work, a tip, and a commission that needs escrow.

## What the platform keeps

| Kept by the platform | Kept on chain |
|---|---|
| Which seller owns which wallet (proved by a signature) | Every payment, with its order reference, payee, amount and fee |
| The order: what is sold, for how much, at which fee | For a commission: the deal, its deadlines and how it closed |
| Who may use the payment method (identity, age, residence, sanctions) | Nothing else |

The chain is the record of money. The platform's database is a copy for its own pages and is rebuilt from the chain
if it is lost.

## 1. The seller registers a wallet

The seller signs a message naming their account and a one-time code; the server recovers the address from the
signature and stores it. Never accept an address typed into a form: a typo, or an attacker who has the session,
would send the seller's money elsewhere.

Changing the wallet later should wait (for example 72 hours, with an email to the seller) and should not be allowed
while a commission is open. A stolen session then cannot redirect payments before the owner notices.

## 2. Paying for something delivered at once: the splitter

A finished work or a tip changes hands at the moment of payment, so there is nothing to hold.

1. The server makes the order: `payee` = the seller's registered wallet, `amount` = the price, `fee` = the
   platform's share (any rule: a rate, a floor, zero), `feeRecipient` = the platform's wallet, `orderId` = the
   platform's own id.
2. The buyer signs once with `signSplit({ splitter, orderId, payee, amount, fee, feeRecipient })`. The signature
   fixes all of these: the splitter derives the token nonce from the payee, the reference, the fee recipient and the fee.
3. The platform's gas wallet submits it (`submitSplit`, or a call to `PaySplitter.pay`), so the buyer needs no gas.
4. The server checks the result with `verifySplit({ txHash, splitter, orderId, payee, amount, fee, feeRecipient })`
   and only then unlocks the purchase.

`verifySplit` compares the fee as well as the payee and the amount. The splitter's event records what was paid, not
what was asked, so a buyer who signed the same order with a smaller fee would otherwise be counted as paid. Pass
`allowRefusedFee: true` only if you accept the rare case where the token refused the fee transfer (a frozen fee
wallet), in which the seller receives the full amount.

## 3. Paying for work not yet delivered: the escrow

A commission is paid before the work exists. `ServiceEscrow` holds the payment under terms both sides signed: the
seller's offer signature covers every term, and the buyer's payment signature is bound to that offer. The money can
only go to the buyer, the seller or the fee recipient, by the rules in [SPEC.md](SPEC.md). The platform has no key
that moves it and no vote in a disagreement: deadlines decide.

- The seller signs the offer (`signOffer`), the buyer signs the payment (`signPayment`), the platform's relayer opens
  the deal with both signatures (`openWithSignatures`).
- Delivery, release, rejection, refund, split, extension and dispute are signed by the party and relayed
  (`actBySig`). Release after the review period can be sent by anyone.
- The platform's watcher reads `Opened`, `Acted` and `Closed` events and moves its own order to match. Its pages
  never move money; they only collect signatures.

## 4. The platform's relayer

The relayer is a key that holds gas money only. Before sending anything it checks that the signature belongs to the
signed-in user's registered wallet, that the terms equal the order on the server, that the user and the site are
within their limits, that no party is on a sanctions list, and that a simulation succeeds. It sends one transaction
at a time and records every decision. `server/relay.cjs` is the reference.

If the relayer is down or the platform closes, users can still act directly from their wallets (they then pay their
own gas). Nothing waits on the platform.

## 5. The fee

The fee is a number the platform puts in each order. Without card fees or payout fees, the platform's cost per payment
is the gas of one transaction (see [GAS.md](GAS.md)), so a small rate works; a floor of one token unit keeps very
small payments from costing the platform money.

## 6. The marketplace server: all of the above over HTTP

`server/marketplace.cjs` puts steps 1, 3, 4 and 5 behind one HTTP server, so a site in any language adds escrow
between its own users without writing chain code. Run it next to the site:

    npx yenrail market            # settings from .env: server/market-standalone.cjs lists them

or mount `createMarketplace(opts)` in a Node server (`require("yenrail/marketplace")`, types in
`server/marketplace.d.ts`).

**Who calls what.** The site's server holds the API key and calls `/v1/*`. The site's pages never see the key: the
server asks `POST /v1/sessions { userId }` for a short sign-in (30 minutes by default) and gives it to the page, which
calls `/config` and `/me/*` with it. Users sign everything in their own wallet (or the passkey wallet); the server
checks each signature against the deal it keeps and sends it with the relayer, which pays gas only.

| The site's server (API key) | |
|---|---|
| `POST /v1/sessions { userId, minutes? }` | a sign-in for one user's page |
| `GET /v1/users/:id` | the user's wallet and whether they agreed to the current terms |
| `POST /v1/deals { orderId, payerId, payeeId, amount, fee?, buyerFee?, deliverDays?, reviewDays?, revisionDays?, rejects?, offerDays?, metadata? }` | a deal; the same request again returns the same deal (200), other terms for the same order are refused (409) |
| `GET /v1/deals/:id`, `GET /v1/deals?orderId=` | read it back |
| `POST /v1/deals/:id/cancel` | before the money is in only |
| `GET /v1/events`, `POST /v1/events/:id/resend` | the webhook log |

| The user's page (session) | |
|---|---|
| `GET /config`, `GET /me` | the chain, the contracts, the consent items; the user's wallet |
| `POST /me/wallet/challenge`, `POST /me/wallet { address, signature, consent }` | register a wallet with one signed message (no gas). A change waits `WALLET_CHANGE_HOURS` and is refused while deals are open |
| `POST /me/consent { consent }` | agree again after the terms changed |
| `GET /me/deals/:id` | the deal as this user sees it, with the steps they may take now (`actions`) |
| `POST /me/deals/:id/prepare { step: "offer" \| "pay" \| "cancel" }` | the typed data to sign |
| `POST /me/deals/:id/offer`, `POST /me/deals/:id/pay` | the payee agrees; the payer pays. If the payer's wallet is short, the signature is kept and the deal opens when the tokens arrive (up to `RESERVE_DAYS`) |
| `DELETE /me/deals/:id/reservation { signature }` | the payer voids that signature **on chain** (the token's `cancelAuthorization`): no one, the server included, can use it afterwards |
| `POST /me/relay { to, data }` | the later steps (deliver, release, reject, dispute, extend, a split), signed by the user; only the escrow's own calls are sent |

The page side is two lines with the SDK:

```html
<script src="https://market.example/sdk/yenrail.js"></script>
<div id="deal"></div>
<script>
  Yenrail.marketPanel('#deal', { endpoint: 'https://market.example', dealId: 'md_…', locale: 'ja',
    token: () => fetch('/escrow-token').then((r) => r.text()) });   // your server: POST /v1/sessions
</script>
```

`marketPanel` shows the consent items and the wallet registration first when needed, then the amount, the state and a
button for each step the user may take. `Yenrail.market(...)` is the same without the UI (`registerWallet`,
`agree`, `pay`, `cancelReservation`, `act`).

**Webhooks** (`Yenrail-Signature`, as for the checkout): `deal.offered`, `deal.reserved`, `deal.funded`,
`deal.delivered`, `deal.rejected`, `deal.disputed`, `deal.extended`, `deal.split_proposed`, `deal.closed`,
`deal.payout_deferred`, `deal.reservation_cancelled`, `deal.reservation_ended`, `deal.cancelled`, `deal.expired`,
`wallet.change_requested`, and `deal.reminder` (3 days and 1 day before a deadline, with `to` and `userId`: send it to
the user). A deal that would settle by itself when the review period ends does so only after both reminders were
answered 2xx by an endpoint, so no one is paid out of a silence the site never told them about.

**Clients for the site's server**, one file each, no dependency, with webhook verification:

| Language | File | Checked by `scripts/e2e-market-clients.cjs` |
|---|---|---|
| Node (Express, Next.js, Nest) | `examples/market/node/yenrail-market.mjs` | Node 24 |
| Python (Django, Flask, FastAPI) | `examples/market/python/yenrail_market.py` | Python 3.12 (Docker) |
| PHP (Laravel, WordPress, Symfony) | `examples/market/php/YenrailMarket.php` | PHP 8.3 (Docker) |
| Ruby (Rails, Sinatra) | `examples/market/ruby/yenrail_market.rb` | Ruby 3.3 (Docker) |
| Java 11+ (Spring Boot) | `examples/market/java/YenrailMarket.java` | Java 17 |
| Go | `examples/market/go/yenrail/market.go` | Go 1.23 (Docker) |
| .NET 6+ (ASP.NET Core) | `examples/market/csharp/YenrailMarket.cs` | .NET 8 (Docker) |

**The project fee.** An escrow deployed with `PROJECT_RECIPIENT` and `PROJECT_FEE` (scripts/deploy.cjs) takes that much out of each deal's fee for the project, fixed for good. The marketplace server reads it from the contract and adds it to the site's own fee (`FEE_RATE`, `FEE_FIXED`), so the deal shows one fee (`fee`) and its part (`projectFee`). It is owed however the deal ends: when the money returns to the payer (a cancellation, a refund, a missed deadline) it is not returned, like a card processor's fee, and comes out of what returns. The site's own part stays proportional to what the payee receives.

**Fee rules.** `amount` is the price. The site's fee (`fee` per deal, or the rule: `FEE_RATE` percent or `FEE_TIERS` bands, plus `FEE_FIXED`, held between `FEE_MIN` and `FEE_MAX`) comes out of what the payee receives. A buyer fee (`buyerFee` per deal, or `BUYER_FEE_*` in the same forms) is added on top: the payer pays and the escrow holds `price + buyerFee`. `FEE_TIERS=0:10,10000:5` takes 10% of the first 10,000 and 5% of the rest, like income tax, so a larger price never pays a smaller fee. A deal sent with `fee` or `buyerFee` uses those for that deal (`"0"` for none): member levels, promotions and per-category rates are the site's to compute. A deal whose fees would leave the payee nothing is refused with `fee_too_high`, never made with a quietly lowered fee. The deal shows `price`, `buyerFee`, `sellerFee`, `fee` (their sum with the project fee) and `payeeReceives`.

**What the site still decides**: who may use it (`ELIGIBLE_URL`, sanctions lists), the consent text
(`CONSENT_VERSION`, `CONSENT_FILE`), the fee (`FEE_RATE` or `FEE_TIERS`, `FEE_FIXED`, `FEE_MIN`, `FEE_MAX`, `FEE_RECIPIENT`, and the same `BUYER_FEE_*` for a fee the payer pays on top), and the terms of each deal.
The server never judges a dispute: the contract's rules and the two users' own signed proposals decide.

## Before real money

Read [LEGAL.md](LEGAL.md). Whether the platform needs a licence depends on where it and its users are and on what it
does: holding nothing and deciding nothing is the design, but paying gas for users and screening them are activities
a regulator may still want to hear about. The first adopter keeps all of this switched off until its regulator has answered.
