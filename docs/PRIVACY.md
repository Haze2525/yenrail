# Privacy: what the chain shows, and what Yenrail does about it

Every payment is a public record. Anyone can read a transfer's sender, recipient, amount and time, forever. This page says what that exposes, what Yenrail changes, and what it does not change.

## What a buyer could learn before

A shop that is paid at one fixed address publishes its whole sales ledger to every buyer: the buyer sees the shop's address in their own wallet, opens it in a block explorer, and reads every other payment to it (who paid, how much, when). For a creator with a small, known audience this can reveal who their customers are and what each of them spent.

## What Yenrail does: one address per order

Give `payeeKey` (the shop's extended public key, an `xpub`) instead of `payee`:

```js
createCheckout({ payeeKey: XPUB, rpcUrl, gasWallet, splitter });          // one-time payments and payment links
createSubscriptions({ payeeKey: XPUB, contract, rpcUrl, gasWallet });     // each subscription
```

Each invoice, payment link and subscription is then paid to an address of its own, the next child of `m/44'/60'/0'/7` (non-hardened, so the server derives addresses from the `xpub` and never holds a key that can spend). A buyer sees one address that has received their payment and nothing else.

- `scripts/receiving-key.cjs` prints the `xpub` from your recovery phrase (read from a file or stdin, never from the command line). Keep the phrase offline; the server takes only the `xpub` and refuses an `xprv`.
- Checkout uses indexes from 0, subscriptions from 1,000,000,000 (`RANGES` in `server/receiving.cjs`), so several servers can share one `xpub` without ever handing out the same address.
- The next index is kept in the store. Your dashboard, `GET /v1/shop` balances and webhooks still see every sale: the server knows all the addresses it handed out and reads them from the chain.
- Escrow is not derived: the seller signs the terms and later acts on the deal (delivery, refunds), so the seller's address is one their own wallet holds. Use a wallet you keep for selling.

## One address per customer

When the buyer is signed in to your site, pass your own id for them:

```js
checkout.createInvoice({ amount: "1200", orderId, customer: user.id });   // also POST /v1/invoices { customer }
subs.createPlan({ amount: "500", interval: "month", customer: user.id });
```

All of that customer's orders are then paid to one address of their own (subscriptions to another, in their own range). The customer who looks it up sees their own history and no one else's; your lists show each customer's payments together; and there are far fewer addresses to sweep. The id is kept in the store as a hash. Without `customer`, each order still gets its own address. Payment links are open to anyone, so they always get one address per link.

## One key per seller

On a server with many sellers (the hosted service, or a marketplace), each seller sets their own xpub, so each seller's addresses come from their own recovery phrase and only they can move the money. In the hosted console: Settings, "An address per order" (an owner, after a fresh passkey; `POST /console/account/payee-key`). A seller who changes keys keeps the earlier key's sales in the lists and the balance (`formerPayeeKeys` in `createCheckout`); removing the key goes back to the account's one wallet.

## One address per deal on a marketplace

With the passkey wallet, registering on a marketplace (`server/marketplace.cjs`) also hands the site a receiving key:
the public half of a hardened branch of the wallet's receiving key, chosen from the site's origin. The site derives a
new payee address for every deal from it; the payee's offer and steps are signed by that address, and the payout
lands there. On chain, the seller's deals are not linked to each other or to the wallet they registered, and two
sites cannot tell that their sellers are the same person (each gets a different branch). The site's server still
knows which user each address belongs to, as it knows the registered wallet today.

- Only the wallet (or its recovery phrase) can derive the keys. The server refuses a private extended key.
- What stays visible: the buyer's address, the amount and the time. The buyer pays from their own wallet.
- Moving the money out of the deal addresses together links them (below). Spend from them, or sweep rarely.
- A wallet that is not the passkey wallet registers without a receiving key and is paid at its own address.
- The passkey wallet never combines addresses on its own: a send is paid by one address (this wallet, or the
  smallest receiving address that covers it), and each address can be redeemed at JPYC EX on its own once it is
  registered there. JPYC EX knows who registered it, as the law asks; the public chain does not.
- The wallet reads the balances of its receiving addresses through its RPC: whoever runs that RPC could group them.
  Run the wallet's RPC yourself, or accept that its operator sees this.

## Sweeping, and the trade-off it brings

The money stays at the per-order addresses until you move it. `scripts/sweep.cjs` signs a transfer from each address that holds a balance to one address you choose; a separate gas wallet sends them, so the per-order addresses never need gas.

```
node scripts/sweep.cjs --phrase phrase.txt --to <your address> --rpc <polygon rpc> --gas-key gas.txt [--dry-run]
```

Every invoice takes an address whether it is paid or not, so there are long runs of empty ones. The script looks until 1,000 addresses in a row are empty (`--gap`), or at exactly `--count` addresses: `addressesUsed` from `GET /v1/shop`.

Moving several addresses into one in the same hour links them again: anyone watching sees the transfers arrive together. To keep the separation:

- sweep rarely (monthly, say), not after each sale;
- sweep into an address you never use for receiving, never publish, and never pay buyers from;
- or leave the money where it is and spend from the per-order addresses directly.

## What the servers keep about people

Yenrail asks for no email, phone number, postal address or real name, and writes no IP address or browser
details to disk. What each part keeps:

| Part | Kept | Not kept |
|---|---|---|
| Checkout (`server/checkout.cjs`) | per invoice: amount, your `orderId` and `memo`, the paying wallet's address, the transaction, the receiving address; a signature made ahead only until it is used or lapses | names, emails, IPs |
| Customer ids (`customer`) | an HMAC of the id with a random key made for that store (`rcv_secret`), and the address index | the id itself |
| Subscriptions | the plan, the paying wallet's address, the periods collected | anything else about the payer |
| Hosted service (`server/hosted.cjs`) | a display name the person chooses, passkey public keys, sign-in sessions (as hashes, until they expire; swept every 10 minutes), the audit log with ids only | emails, passwords, IPs, devices |
| Rate limits (`server/limit.cjs`) | client addresses, in memory for one minute | anything on disk |
| Events (`server/events.cjs`) | each notice as it was sent (the payment: amount, your `orderId`, `memo` and `metadata`, the paying wallet's address) and what each endpoint answered; removed after 90 days (`eventKeepDays`) | anything the payment itself does not hold |
| Refunds | the payment's id, the amount, your `reason`, the two wallet addresses, the transaction | names, bank details |
| Idempotency keys | a hash of the key and of the request, and the answer; removed after a day | the key itself |
| Receipts (`server/receipt.cjs`) | nothing new: made on request from the invoice and the shop's own details | the buyer's name (a receipt has no addressee) |
| Standalone server log | method, path, status, time taken | client addresses, query strings, keys |

A person deletes their own user in the console (You, "Delete your user"; `POST /auth/delete` after a fresh passkey):
their name, passkeys and sessions are removed, and the audit log, which holds only ids, then names no one. A
shop's `orderId` and `memo` are written by the shop: keep names and emails out of them. The file store
(`fileKv`) is written readable by its owner only.

## What Yenrail does not do

- **No shielded pool or mixer.** Hiding amounts and senders needs everyone's money in one pool, which is how mixers
  work: it invites laundering, the token's issuer can freeze the pool and everyone in it, and authors of such pools
  have been prosecuted. Address separation (above) is as far as this goes.


- **It does not pool or mix.** Payments are not gathered into a shared address with other shops' money, and nothing is done to hide where money came from. A pooled address would make the operator a holder of other people's money, and mixing is what money-laundering controls exist to stop. Address non-reuse only stops a buyer from reading a seller's other sales; the transfers themselves stay as traceable as any other.
- **It does not hide the buyer.** The payer's address is in every transfer, and the shop sees it. A buyer who wants their purchases kept apart should pay from an address used for nothing else.
- **It does not hide amounts or times.** Prices that are unusual can still identify a sale.
- **The fee recipient and the relay see everything they are paid from.** The fee (5 JPYC by default) goes to one public address, which therefore receives a transfer from every split payment. The fee carries no order data, but its stream shows when the shop sells.
- **The shop's server knows all the addresses.** Anyone who gets the server's database or `xpub` can list every sale. Treat the `xpub` as confidential (it cannot spend, but it reveals everything).

Never put names, emails or order contents on chain. References are hashes of your invoice ids.
