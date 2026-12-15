# Yenrail

Non-custodial escrow payments for stablecoins. A buyer pays into a contract, the seller delivers, and the money goes to the seller when the buyer confirms or the review period runs out. The platform that embeds it never holds the money and has no power to move it.

> **Status: runs on Polygon mainnet (the shared contracts are deployed) and on the Amoy testnet.** Bugs and ideas: issues.

日本語で、プログラムを書かない人向けの説明: [docs/WHAT-IS.ja.md](WHAT-IS.ja.md)
> The servers refuse to start on a mainnet (`CHAIN_ID` other than 80002 Amoy or 31337 local) unless you set `ALLOW_MAINNET=1`. Try it on Amoy; report what you find ([SECURITY.md](../SECURITY.md) for anything that could lose funds).
> See [SECURITY.md](../SECURITY.md) and [docs/THREAT_MODEL.md](THREAT_MODEL.md).

日本語の説明は [docs/README.ja.md](README.ja.md)。

**Deciding whether your company should adopt it?** Start with [docs/FOR-COMPANIES.md](FOR-COMPANIES.md) (日本語: [FOR-COMPANIES.ja.md](FOR-COMPANIES.ja.md)).

## Sell in a shop: two lines, 1 yen per payment

The buyer signs once in their wallet and pays the price, nothing more. Nobody holds the money in between. With a gas wallet on your server the buyer pays no gas either (on Polygon a payment costs you well under a yen of gas, estimated). Any business, any size, company or individual: there is no application and no review, because there is no one in the middle to apply to.

**The fee is 5 JPYC per payment** on Polygon, taken out of what the shop receives, whatever the amount. It pays for the shop's gas (the gas station tops up the shop's gas wallet from it) and keeps this project maintained. It is not a percentage and there is no monthly charge.

```js
// server (Node)
const { createCheckout } = require('yenrail/checkout');
const checkout = createCheckout({ payee: SHOP_WALLET, rpcUrl, gasWallet, splitter: SPLITTER, onPaid: (inv) => fulfil(inv.orderId) }); // JPYC on Polygon by default
app.use('/pay', checkout.handler);                                       // line 1
const invoice = await checkout.createInvoice({ amount: '1200', orderId }); // at checkout
```

```html
<!-- page -->
<div id="pay"></div>
<script src="yenrail.js"></script>
<script>Yenrail.checkoutButton('#pay', { endpoint: '/pay', invoice: INVOICE_ID, wallet: WALLET_URL, onPaid })</script>  <!-- line 2 -->
```

How the fee is taken without a second signature: with `splitter` set (a deployed `PaySplitter`, a contract with no owner that keeps nothing), the buyer's one signature goes to the splitter, which in the same transaction sends the fee (5 JPYC by default) to the fee recipient and the rest to the shop. The fee can never block a sale: if the token refuses the fee transfer, the shop receives the full amount. Without `splitter` the payment is the token's own transfer straight to the shop, and no fee is taken. A marketplace can set its own `fee` and `feeRecipient` instead. The project fee goes to the maintainer's address in `PROJECT_FEE` (`server/checkout.cjs`), on Polygon only; test chains take none.

**Sign now, pay when the money arrives.** A buyer who has a wallet but no JPYC yet can still check out: they sign the payment, the server keeps the signature, and the payment runs by itself when the JPYC reaches their wallet (`reserve`, `settle`, `watch`; needs the gas wallet). They do not have to come back. The signature can only ever pay this shop this amount, it expires with the invoice, and the buyer can cancel it. Nobody advances money: until the tokens arrive the shop holds a promise, not a payment. `onPaid` fires when the money is in; `onReserved` fires at the signature, and handing goods over then is selling on credit, at the shop's own risk.

Every payment is a public record on the chain: the splitter's `Paid` event carries the invoice reference, the payer, the shop, the amount and the fee. A shop can rebuild its sales ledger from the chain at any time, and nobody can alter it. The other side of that: anyone who knows a shop's wallet address can read what it received and when. **Give `payeeKey` (your `xpub`) instead of `payee` and every order is paid to an address of its own**, so a buyer who looks up the address they paid sees their own payment and nothing else; your dashboard and API still see every sale. Nothing is pooled or mixed. What this hides and what it does not, and how to sweep without linking the addresses again: [docs/PRIVACY.md](PRIVACY.md). Put no names, emails or order contents on chain; the reference is a hash.

**No wallet app? A passkey is the wallet.** Add `wallet: WALLET_URL` to the button and buyers without MetaMask or any other app pay with their fingerprint, face or PIN. The wallet (`wallet/`, a static page) runs on its own origin and opens in a popup; its key is derived from the passkey's PRF output, so nothing is stored anywhere and the same passkey opens the same wallet on every device it syncs to. Your page never sees a key. Before it signs, the wallet shows which site is asking, who receives how much and the fee, and it checks that against the signed nonce: a page that lies about the recipient is refused. Host it on a host name of its own (a passkey is bound to its host name, so no other page there may share it).

The same wallet, on its own, is a way to get paid with no website and to hand money over:

- **Payment links.** Pick an amount and a note, and the wallet makes a link. Whoever opens it pays with a passkey. No shop, no server of yours.
- **Gift links.** Send JPYC as a link (by LINE, mail, anything). Whoever opens it claims it into a new passkey wallet in under a minute. Until it is claimed the sender can take it back. The link carries a key after `#`, which browsers never send to a server; whoever holds the link can take the money, like cash.
- **Send, history, CSV.** Send to an address; read every payment with the other party and the fee; save the year's history as CSV for the books.
- **Signed and waiting.** Signatures made ahead for shops are listed with what is still owed ("once 1,200 more arrives, every waiting payment runs"), and each can be cancelled.

These run through a **public relay** (`server/pay-relay.cjs`): it sends signed `PaySplitter` payments and pays the gas, and it is paid 1 JPYC out of each payment. It only sends a payment whose fee goes to its own address, so spam costs the spammer, and it never holds anyone's tokens. Anyone can run one; a wallet uses whichever relay its host names.

**An API for the seller, and a dashboard built on it.** Add `apiKey` and the same handler serves the shop's API at `/pay/v1` and a dashboard at `/pay/dashboard`. The API gives every payment (paid, signed and waiting for funds, unpaid, expired) with filters, pages and CSV; totals for any window, by hour, day, week or month in the seller's time zone, with new customers; customers; payment links; invoices for a server that is not Node; and signed webhooks (`payment.paid`, `payment.reserved`) for every payment to the shop, wherever it was made. A second key (`readKey`) only reads. The dashboard is a template that uses these calls and nothing else (balance, period comparisons, a chart, payments with their timeline, customers, payment links, and an API page with ready-to-copy examples), so you can change it or write your own screen, spreadsheet or chat alert on the same calls. Paid payments are read from the chain, so a lost database loses no sales. The reference is [docs/API.md](API.md).

```js
createCheckout({ payee, rpcUrl, gasWallet, splitter, apiKey: process.env.YENRAIL_API_KEY, walletUrl: WALLET_URL,
  webhooks: [{ url: "https://your-shop.example/yenrail-hook", secret: process.env.YENRAIL_HOOK_SECRET }] })
// curl -H "Authorization: Bearer $KEY" https://your-shop.example/pay/v1/summary?by=day&tz=Asia/Tokyo
// https://your-shop.example/pay/dashboard  (asks for the key once)
// https://your-shop.example/pay/register   (a register for a shop counter: amount, QR code, paid)
```

**No server of your own: the hosted service.** `server/hosted.cjs` runs all of this for many shops at once. People sign in with a passkey (no password, no email); each shop is an account with its own wallet, keys, webhooks and dashboard, and the buyer still pays the shop's wallet directly. A personal account is free. An organization adds members with roles (owner, admin, viewer), invitations by link and an audit log, and pays per member and 30 days in JPYC, prorated, through the same checkout into the operator's wallet. If it stops paying, the team loses access but the shop does not: payments, keys and webhooks keep working and the first owner can still sign in and pay. Try it at http://localhost:4176 with `npm run demo:shop`; the guide is [docs/HOSTED.md](HOSTED.md). The seat price there is a placeholder.

The server fixes the recipient, the amount and a nonce derived from the invoice, so a signature for anything else fails on chain, and one signature or one transaction can never pay two invoices. An invoice is marked paid only after the server reads the transaction from the chain. A buyer with no wallet or no JPYC yet sees what to do and where to get it, and the invoice waits for them (a day by default). The button speaks Japanese in a Japanese browser. Try it: `npm run demo:shop` (local chain, mock token) and open http://127.0.0.1:4174 (Japanese: `?lang=ja`; a buyer with no JPYC: `?empty=1`; a buyer with no wallet app: `?app=0`). The passkey wallet is at http://localhost:4175, a different origin.

## For a company's systems

- **Not Node?** `npx yenrail serve` runs the checkout as a server of its own from environment variables (`.env.example`, `Dockerfile`, `docker-compose.yml`). Your server makes invoices over HTTP; your page loads `/sdk/yenrail.js` from it. The API is described in [docs/openapi.json](openapi.json).
- **Refunds**: the server prepares a transfer back to the original payer for at most what was paid; the shop's wallet signs it (`npx yenrail refund`). No server key can send one.
- **Safe retries**: `Idempotency-Key` on every POST.
- **Notices that survive a restart**: webhooks are kept in the store until answered, and `GET /v1/events` reads them back.
- **Stores**: SQLite (one server) or PostgreSQL (a standby takes over).
- **Operations**: `/healthz`, `/readyz`, `GET /v1/health`, Prometheus metrics, a scheduled check of the store against the chain.
- **Japan**: receipts with the fields of a qualified simplified invoice, and [legal](LEGAL.ja.md), [accounting](ACCOUNTING.ja.md) and [security questionnaire](SECURITY-CHECKSHEET.ja.md) notes in Japanese.

## Templates

`npm run templates` starts them all on a local chain at http://127.0.0.1:4180. Each is a page and a server file in `templates/`.

**From a template to a running shop in four commands:**

```
node scripts/init.cjs cart ../my-shop      # or: one-time, tip, invoice, credits, download, subscription, installments
cd ../my-shop && npm install
cp .env.example .env                        # RPC_URL, GAS_WALLET_KEY, PAYEE_XPUB, FEE_RECIPIENT, the contract (Amoy testnet first)
npm start
```

The folder holds the template's server and page, `app.cjs` (serves both), `.env.example` (names only) and a `.gitignore` that keeps `.env` out of git. `server/chain.cjs` builds the templates' chain settings from those variables and refuses a recovery phrase or a private key where only public values belong. What each key can do if it leaks, and what to do then: [docs/KEY_LEAK.md](KEY_LEAK.md).

- **Cart** (`templates/cart/`): several products and quantities in one payment, priced on the server.
- **Pay what you want** (`templates/tip/`): tips and donations within limits; no name or message kept.
- **Invoice** (`templates/invoice/`): an amount and a due date, sent as a link, paid from any wallet.
- **Installments** (`templates/installments/`): one price in equal monthly parts on the subscription contract. A missed part is flagged, never charged late; nothing is lent.
- **Top-up credits** (`templates/credits/`): buy a pack, spend it in your app; a payment reported twice is counted once.
- **Paid download** (`templates/download/`): the file is served only for a purchase the server saw paid on chain, for 24 hours.

- **One-time** (`templates/one-time/`): products and tips through the checkout above.
- **Subscription** (`templates/subscription/`): `contracts/Subscriptions.sol` and `server/subscriptions.cjs`. The buyer signs once (a spending limit for the contract and a mandate naming the amount, interval, number of periods and the shop's address) and pays no gas. The first period is paid at once; afterwards anyone may collect each period once, inside its window (3 days by default), and only to the address the buyer signed. A period not collected in its window is skipped, never charged late. The buyer cancels with one signature; the shop cancels through its gas wallet, which each plan names as a canceller that can cancel and nothing else. The contract has no owner and holds nothing. `Yenrail.subscribeButton` shows the plan, asks for the two signatures and offers the buyer a cancel button; the passkey wallet shows the plan in full before signing and signs a spending limit only for the Subscriptions contracts it knows. Webhooks: `subscription.begun`, `.collected`, `.missed`, `.cancelled`, `.completed`.
- **Escrow** (`templates/escrow/`, `node scripts/init.cjs escrow <folder>`): work made to order, on two pages. The buyer orders and connects a wallet; the seller opens `seller.html#key=<SELLER_TOKEN>` and agrees to the terms with their own wallet (no gas); the server keeps that signature only if it is the seller's over the terms it set itself; then the buyer pays with one signature and the server reads the chain. Delivery, acceptance, rejection, refunds and splits follow from the deal view on both pages. The platform's fee waits in the contract until anyone calls `pushFees(feeRecipient)`, which can send it nowhere else. `scripts/e2e-escrow.cjs` runs both pages in Chrome.

The Subscriptions contract needs a token with EIP-2612 `permit`. The live JPYC contract has it, and the one-time payment, subscriptions and sweeping pass against its real code on a Polygon fork (`FORK_URL=<Polygon RPC> npx hardhat test test/fork-jpyc.cjs`; reports/jpyc-live-check.md).

## What it is

- **One contract per token** (`ServiceEscrow`). No owner, no admin, no upgrade, no pause, no arbiter. Token and per-deal cap are fixed at deployment.
- **Gasless for both parties.** Users only sign (EIP-712). Anyone can relay the signed message; a relayer can deliver or withhold it, but cannot change it.
- **Two ways to pay in**
  - `openWithSignatures`: tokens with EIP-3009 (`receiveWithAuthorization`), such as USDC and JPYC. One signature, no approval.
  - `openWithAllowance`: any ERC-20. An allowance (approve or permit) plus a payment signature bound to the exact terms.
- **A full service flow**, not just "lock and release": seller consent, delivery with a content hash, review period, a fixed number of rejections, each followed by a revision window of at least a day, deadline extension, one dispute extension, refund, reclaim after a missed deadline, and a split that both sides must sign.
- **Works with smart-contract wallets** (ERC-1271) for the escrow's own signatures.
- **A JavaScript SDK with no dependencies** (browser and Node), a reference relayer, and a reference watcher.

## Two ways to use it

| | Direct payment | Escrow |
|---|---|---|
| What happens | The payer signs; the token moves straight from the payer to the payee, and the fee to the platform | The payer funds a contract; the payee is paid on release or when the review period runs out |
| Contract of yours involved | None. Only the token's own EIP-3009 transfer | `ServiceEscrow` |
| Use it when | Goods and money change hands at the same moment: the buyer checks a preview, pays, and the full file unlocks. Also for deposits and tips | Work is delivered after payment and the buyer needs time to review |
| What can go wrong | A buyer may not pay after seeing the preview (no money is ever stuck) | A bug or an issuer freeze could strand escrowed funds |
| SDK | `payDirect`, `verifyDirect` | `signOffer`, `checkout`, `verify` |

Start with direct payment if you can: it has the least code, nothing to audit on your side, and nothing held anywhere.

```js
// payer's browser: one signature for the payee, one for the fee; no approval, no gas
const { txHashes } = await pay.payDirect({ orderId, payee, amount: '100', fee: '5', feeRecipient });

// your server: confirm from the token's own Transfer events, then unlock the delivery
const { ok } = await pay.verifyDirect({ txHashes, payer, payee, amount: '100', fee: '5', feeRecipient, confirmations: 20 });
```

## What the platform can and cannot do

| | |
|---|---|
| Move or redirect escrowed funds | No. Funds only ever go to that deal's payer, payee, or fee recipient (and, out of the fee, the project's fee fixed when the escrow was deployed). |
| Decide a dispute | No. There is no arbiter role. Outcomes come from the parties' signatures and the clock. |
| Change terms after the fact | No. The payee signs the terms; the payer's payment signature is bound to that signature's digest. |
| Stop a user from acting | No. Every relayed action can also be sent directly by the party. |
| Refuse to relay | Yes. A relayer can decline. Users then send transactions themselves. |

The token issuer keeps whatever powers the token has (freeze, pause, upgrade). The contract is built so that a frozen party cannot block the other party's payout: a payout the token refuses is recorded and can be pushed later to its owner.

## Deal lifecycle

```
            open (payer)                    openWithSignatures / openWithAllowance
                │                                          │
                ▼                                          ▼
            Offered ──accept (payee)──────────────────►  Funded
                │                                          │  deliver (payee, before deliverBy)
        cancel (payer)                                     ▼
                │                                       Delivered ──release (payer)──────────┐
                ▼                                          │  reject (payer, limited)        │
             Closed ◄── refund (payee, any time)           │   └─► back to Funded            │
                    ◄── reclaim (payer, after deliverBy) ──┘  releaseAfterReview (anyone,    │
                    ◄── acceptSplit (both signed) ─────────    after the review period) ─────┤
                                                                                             ▼
                                                                                          Closed
```

## Try it

```
npm ci
npx hardhat test                      # contract, signatures, SDK, relayer/watcher, fuzz, smart wallets, hostile token
npx hardhat run scripts/run-all.cjs   # 21 end-to-end scenarios -> reports/run-local.md
node scripts/demo-server.cjs          # http://localhost:4173 sample site on a local chain
```

Against real token code, on a local fork (nothing is sent to the real network):

```
FORK_URL=<polygon rpc> npx hardhat run scripts/run-all.cjs              # real JPYC contract
TOKEN=USDC FORK_URL=<polygon rpc> npx hardhat run scripts/run-all.cjs   # real USDC contract
FORK_CHAIN_ID=1 TOKEN=USDT FORK_URL=<ethereum rpc> npx hardhat run scripts/run-all.cjs   # real USDT contract (allowance path)
node scripts/check-tokens.cjs         # checks the SDK's token presets against live chains
node scripts/mutation-test.cjs        # injects bugs into the contract and expects the tests to fail
```

## Embed it

```html
<script src="yenrail.js"></script>
<script>
  const pay = Yenrail({ contract, rpcUrl, relay: (tx) => fetch('/relay', { method: 'POST', body: JSON.stringify(tx) }).then((r) => r.json()),
                          ...Yenrail.token(8453, 'USDC') });

  // seller: agree to the terms (one signature)
  const offer = await pay.signOffer({ payer, terms: { orderId, payee, amount: '100', fee: '5', feeRecipient,
    deliverInDays: 14, reviewDays: 14, revisionDays: 7, rejects: 2 } });

  // buyer: pay (one signature, no gas)
  const { dealId } = await pay.checkout(offer);

  // both: state of the deal and the actions this account may take
  pay.mount('#deal', { dealId });
</script>
```

```js
// server (Node): never trust what the browser says
const { ok, problems } = await pay.verify({ dealId, orderId, payee, amount, fee, feeRecipient });
const timeline = await pay.trace(dealId);   // who did what, who relayed it, where the money went
const books = await pay.reconcile();        // contract balance == open deals + fees owed + deferred payouts
const rows = await pay.journal();           // every movement of money, one row each, for bookkeeping
fs.writeFileSync('escrow.csv', Yenrail.toCsv(rows));
```

## What has been checked

| Check | Result |
|---|---|
| Unit and integration tests | 366 passing (21 more need a fork, PostgreSQL or chain id 137 and run in their own jobs), on Node 20 and 22 in CI |
| Coverage of `ServiceEscrow.sol` | 100% lines, statements, functions; 98.8% branches (the missing ones are the constructor's rule for JPYC on Polygon, which only runs on chain 137 and is tested by `npm run test:polygon`). CI fails if it drops (`scripts/check-coverage.cjs`) |
| End-to-end scenarios | 21 / 21 locally, on a Polygon fork with the real JPYC contract, and with the real USDC contract; 18 / 18 on an Ethereum fork with the real USDT contract (allowance path; three scenarios do not apply to USDT) |
| Randomised operation sequences | conservation of funds, no gain for outsiders or the relayer, no stuck funds, ledger matches events |
| Mutation testing | every injected bug is caught (see `reports/mutation.txt`) |
| Static analysis (Slither) | runs in CI and fails on a high or medium finding |
| Internal reviews | two passes in December 2026, contracts and then servers and pages: what was found and fixed is in [docs/REVIEW-2026-12.md](REVIEW-2026-12.md) |
| Token presets | name, version, decimals verified against live chains (see `reports/tokens.md`) |


## Known limitations

- Fee-on-transfer and rebasing tokens are rejected. The escrow does not take native coins (ETH, POL); use the wrapped token. (The any-coin checkout does, through `CoinPay`.)
- **The escrow does not judge what was delivered.** A seller who declares a delivery, redelivers after each rejection and waits is paid when the review period ends. The buyer's tools are the rejections, one dispute (14 more days) and an agreed split. Start with small amounts with someone you do not know.
- The project's 1 JPYC is fixed in the contract for the escrow only. The shop checkout takes 5 JPYC by default and can be configured otherwise; a payment link's fee goes to the relay that sends it.
- EIP-3009 and permit signatures need an EOA. Smart-contract wallets pay through `openWithAllowance` after an on-chain `approve`.
- No third-party arbitration. If the parties cannot agree on a split, the clock decides.
- A payee frozen by the token issuer still receives nothing until unfrozen; the amount stays recorded for them in the contract.
- EVM chains only.

## Layout

| | |
|---|---|
| `contracts/ServiceEscrow.sol` | the escrow |
| `contracts/EscrowFactory.sol` | deterministic per-token deployment (CREATE2) |
| `sdk/yenrail.js` | SDK, single file, no dependencies |
| `server/relay.cjs`, `server/watcher.cjs` | reference relayer and watcher |
| `server/checkout.cjs`, `server/shop-api.cjs`, `dashboard/` | shop checkout, its API and the dashboard template |
| `contracts/Subscriptions.sol`, `server/subscriptions.cjs` | subscriptions: one mandate, one collection per period |
| `server/receiving.cjs`, `scripts/receiving-key.cjs`, `scripts/sweep.cjs` | an address of its own per order, and sweeping ([privacy](PRIVACY.md)) |
| `templates/` | nine payment templates with their server files (`npm run templates`); `scripts/init.cjs` copies one into a new folder |
| `server/hosted.cjs`, `server/webauthn.cjs`, `server/kv.cjs`, `console/` | the hosted service: passkey sign-in, accounts and organizations, the plan, the console |
| `test/` | tests |
| `scripts/` | scenarios, mutation testing, token checks, demo, testnet runner |
| `docs/` | [for companies](FOR-COMPANIES.md), [integration guide](INTEGRATION.md), [operations](OPERATIONS.md), [deployment](DEPLOYMENT.md), [specification](SPEC.md), [threat model](THREAT_MODEL.md), [hosted service](HOSTED.md), [marketplaces](MARKETPLACE.md), [versioning](VERSIONING.md), [gas](GAS.md), [legal](LEGAL.md), Japanese README |

## Legal

This is software, not legal advice. See [docs/LEGAL.md](LEGAL.md) for the questions to settle before handling real money. Whether running a relayer, embedding escrow, or accepting a given token is regulated depends on where you and your users are. Sanctions screening in the reference relayer is there on purpose; do not remove it.

## Names

Yenrail is an independent open-source project. It is not affiliated with, endorsed by or in partnership with JPYC Inc., Circle, Polygon Labs, MetaMask, WooCommerce, EC-CUBE or any other company named here; their names are used only to say what this software works with. JPYC is a trademark of JPYC Inc. QR Code is a registered trademark of DENSO WAVE INCORPORATED.

## License

Apache-2.0. See [LICENSE](../LICENSE).
