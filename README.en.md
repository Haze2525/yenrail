# Yenrail

Open-source software for taking payments in JPYC, the Japanese yen stablecoin. Anywhere you sell goods or services, online or at a counter, it fits: a few lines on your page, or a plugin.

> Runs on Polygon mainnet, and on the Amoy testnet for trying it out. Bugs and ideas go to [Issues](https://github.com/Haze2525/yenrail/issues).

![The register: the shop types an amount, a QR code appears, the customer pays on a phone, the screen turns to "received"](docs/img/register.gif)

日本語: [README.md](README.md)

## Why use it

- **5 JPYC a payment**: the same for a 1,000-yen purchase and a 100,000-yen deal. Card payments take a percentage
- **Paid on the spot**: the money is in the shop's wallet the moment the payment goes through. No payout schedule
- **No payment company in the way**: start without a contract with one. No card-network rules on what you may sell, no reserves or held payouts. What applies is the law and JPYC's terms of use
- **Easy for buyers**: one approval in their wallet. No gas, and no app needed: a fingerprint or face will do
- **You never hold customers' money**: it moves from the buyer straight to the shop, so there are no customer funds to manage
- **No chargebacks**: nobody can pull back a payment after the sale
- **Free, on your own server**: open source, no monthly charge

## How a payment works

One JPYC is worth one yen. It sits in a wallet on a phone or in a browser.

All the buyer does is approve one prompt in their wallet: "pay this amount to this shop". That approval is a signature. The shop's server takes the signature and sends the payment to Polygon, a public ledger. The ledger's fee (gas) is paid from a gas wallet the shop's server makes for itself, so the buyer only needs JPYC. A gas station keeps that wallet topped up out of the 5 JPYC fee, so the shop never has to buy the chain's coin (POL).

The money moves from the buyer's wallet straight to the shop's. No company holds it in between, so it is in the shop's balance as soon as the payment is on the ledger. The only key on the shop's server pays gas, and it cannot move the shop's sales.

### Three kinds of payment

**One-time**

```
buyer's wallet ──one signature──▶ shop's wallet
                               └─ 5 JPYC fee, split off in the same transaction
```

Web shops and the counter register use this. A refund is sent back from the shop's wallet.

**Escrow (work made to order)**

```
client ──pays──▶ contract ──delivery accepted──▶ provider
                     └─ nothing delivered by the deadline ──▶ back to the client
```

The contract is a program on the ledger. It does what the terms say and nothing else, and nobody, the site included, can change it midway. The money is in the contract before work starts, so the provider can check it is there. The client gets a review period after delivery, can send the work back for revision, and the two can agree on a split. When the review period ends, the provider is paid.

**Subscriptions**

```
member's wallet ──one signature──▶ each period's amount, once a period
```

One signature at the start lets the shop collect a fixed amount once a period, up to a set number of periods. The member cancels with one signature. A period that could not be collected is never charged later.

## Compared with other ways to pay

| | Card | Bank transfer | Yenrail |
|---|---|---|---|
| Shop's fee | about 3–4% of the payment | none (the payer pays the transfer fee) | 5 JPYC a payment |
| When the shop has the money | days to weeks | after someone checks the account | with the payment |
| What it takes to start | an application to a payment company | a bank account | a wallet and a server |
| A way for the payer to reverse it later | chargebacks | none | none |

## What people build with it

One-time payments, escrow and subscriptions cover most ways of selling.

- **Web shops**: mail order, carts, invoices, installments
- **Paid downloads**: audio, illustrations, PDFs. WordPress (WooCommerce) and EC-CUBE have plugins
- **A register on a counter**: type an amount on a tablet, show a QR code, the customer pays with their phone camera
- **Freelance marketplaces, like Fiverr or Upwork**: the client's money goes into the escrow and reaches the provider on acceptance. The site can add its own fee
- **Memberships and fan clubs**: subscriptions, collected every month
- **Tips and donations**: the buyer chooses the amount
- **Credits and top-ups**: customers pay in JPYC ahead and spend it on your site
- **Events and online courses**: tickets and course fees

Ten ready pages are in `templates/`.

## Run it

```
git clone https://github.com/Haze2525/yenrail
cd yenrail
npm ci
npm run demo:shop
```

A ledger and a test token that live on your machine start a sample shop, a wallet, a dashboard and a register.

| Open | What it is |
|---|---|
| http://127.0.0.1:4174 | a sample shop |
| http://localhost:4175 | the passkey wallet: no app, pay with a fingerprint or face |
| the `dashboard:` address printed at start | the dashboard: sales, refunds, CSV |
| the `register:` address printed at start | the register |

Node 22 or later.

## Add it to a site

Install it in your project:

```
npm install github:Haze2525/yenrail ethers
```

One line on the server, one on the page:

```js
const { createCheckout } = require('yenrail/checkout');
const checkout = createCheckout({ payee: SHOP_WALLET, rpcUrl, gasWallet, splitter: SPLITTER, onPaid: (inv) => ship(inv.orderId) });
app.use('/pay', checkout.handler);
const invoice = await checkout.createInvoice({ amount: '1200', orderId });
```

```html
<div id="pay"></div>
<script src="yenrail.js"></script>
<script>Yenrail.checkoutButton('#pay', { endpoint: '/pay', invoice: INVOICE_ID, onPaid })</script>
```

Not on Node? Run `npx yenrail serve` as a payment server of its own and make invoices over HTTP. There are clients in PHP, Python, Ruby, Java, Go and C#, and samples for Rails, Laravel and Django. The full guide is [docs/GUIDE.md](docs/GUIDE.md).

The shared contracts are already on Polygon mainnet. A shop taking JPYC does not deploy anything of its own (Amoy has them at the same addresses).

| Contract | Polygon address |
|---|---|
| PaySplitter (one-time payments, payment links, the register) | [`0xe49916034ffe87Ad2F38CC651538297A2b91ED78`](https://polygonscan.com/address/0xe49916034ffe87Ad2F38CC651538297A2b91ED78) |
| Subscriptions | [`0xE7202B97A214D82E5579272956fB80966B8E9CEc`](https://polygonscan.com/address/0xE7202B97A214D82E5579272956fB80966B8E9CEc) |

Neither has an owner, and nobody can change either after deployment. Each marketplace deploys its own escrow (`scripts/deploy.cjs`).

The back office is there too: refunds, receipts with the fields Japan's invoice system asks for, an API with webhooks, a dashboard, SQLite or PostgreSQL, and a standby server that takes over. Pay each order to an address of its own and a buyer who looks up the ledger sees nobody else's purchase ([docs/PRIVACY.md](docs/PRIVACY.md)).

![The shop's dashboard: balance, a chart of sales, payments, customers](docs/img/dashboard.png)

## Check that payments work on your server

Point it at your own payment server running on a testnet. It makes one real payment and reports each step.

```
npx -y -p ethers -p github:Haze2525/yenrail yenrail check \
  --api https://staging.example.com/pay --key-file api-key.txt --buyer-key-file buyer-key.txt \
  --phrase phrase.txt
```

What it checks:

- the server answers, reads the chain, has gas, and its store works
- an invoice can be made, and a retried request makes no second one
- one signature from the buyer pays it
- the shop gets the amount less the fee, the fee reaches its recipient, and the buyer pays no gas
- a receipt comes out
- your site receives the webhook
- the books match the chain
- a refund arrives (with `--phrase`)

Where it stops, it says why in one line. Put testnet JPYC from the [JPYC faucet](https://faucet.jpyc.co.jp/) in the test buyer's wallet. It does not run against a mainnet server.

To check on every change, add one step to GitHub Actions. `--json` prints the result as JSON.

```yaml
- name: Payments work (Polygon Amoy)
  run: |
    printf '%s' "$API_KEY" > api-key.txt
    printf '%s' "$BUYER_KEY" > buyer-key.txt
    npx -y -p ethers -p github:Haze2525/yenrail yenrail check --api https://staging.example.com/pay --key-file api-key.txt --buyer-key-file buyer-key.txt
  env:
    API_KEY: ${{ secrets.YENRAIL_API_KEY }}
    BUYER_KEY: ${{ secrets.YENRAIL_TEST_BUYER_KEY }}
```

## Fees

- 5 JPYC per payment (Polygon mainnet only), which also pays for the gas top-ups: one-time payments, escrow, each subscription period, payment links and the register alike. It comes out of what the shop or provider receives; the buyer pays nothing extra
- Fees are not returned, whether a payment is refunded or a deal is cancelled
- No monthly charge

## Testnet runs

Run on Polygon Amoy with the official testnet JPYC:

- One-time payment (payment, receipt, refund): [reports/run-testnet-shop.md](reports/run-testnet-shop.md)
- Escrow (delivery, rejection, acceptance, refund, split): [reports/run-testnet.md](reports/run-testnet.md)
- Subscriptions (completion, cancellation): [reports/run-testnet-subs.md](reports/run-testnet-subs.md)

How it is tested: [docs/GUIDE.md](docs/GUIDE.md). Review notes: [docs/REVIEW-2026-12.md](docs/REVIEW-2026-12.md). Found a way to lose funds? Report it privately as [SECURITY.md](SECURITY.md) describes.

## Names

Yenrail is an independent open-source project, not affiliated with JPYC Inc. or any other company named here. JPYC is a trademark of JPYC Inc. QR Code is a registered trademark of DENSO WAVE INCORPORATED.

## License

Apache-2.0 ([LICENSE](LICENSE))
