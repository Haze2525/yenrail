# Integration guide

How to add escrow payments to a site that already has users and orders. The chain is the source of truth for money; your database is the source of truth for what was ordered.

## Pieces

| Piece | Runs | What it does |
|---|---|---|
| `ServiceEscrow` | on chain, one per token | holds funds, enforces the rules |
| `sdk/yenrail.js` | browser and server | builds signatures, reads state, verifies deals |
| Relayer (`server/relay.cjs`) | your server | sends users' signed messages and pays the gas |
| Watcher (`server/watcher.cjs`) | your server | mirrors events, sends reminders, settles after the review period, reconciles |

The relayer holds one key with a little gas money. That key cannot move users' funds.

## 1. Deploy

See [DEPLOYMENT.md](DEPLOYMENT.md). You end up with `{ contract, token, chainId, decimals, fromBlock }`.

## 2. Wallet addresses

Store each user's wallet address against their account, and let them change it only with a delay and a notice to the old contact address. The relayer uses this mapping to refuse messages that are not from the signed-in user.

## 3. Create the order (server)

When buyer and seller agree, write an order row with: order id, payer wallet, payee wallet, amount, fee, fee recipient, delivery days, review days, revision days, rejections. These are the "expected terms".

## 4. Seller signs the offer (browser)

```js
const pay = Yenrail({ contract, relay, ...Yenrail.token(chainId, 'USDC') });
const offer = await pay.signOffer({ payer, terms: { orderId, payee, amount, fee, feeRecipient, deliverInDays, reviewDays, revisionDays, rejects } });
// send `offer` to your server and store it with the order
```

Nothing is on chain yet. The offer is valid for 14 days by default.

## 5. Buyer pays (browser)

```js
const { dealId } = await pay.checkout(offer);            // one signature
// or, if the buyer has no balance yet:
const { reserved, payment } = await pay.checkout(offer, { reserve: true });
// store `payment`; submit it with pay.submitPayment(payment) once the balance arrives
```

## 6. The relay endpoint (server)

```js
const relay = createRelay({
  signer, escrow, token, decimals,
  wallets: (userId) => db.walletOf(userId),
  expectedOffer: async (userId, payer, terms) => db.orderTerms(terms.ref),   // null => refuse
  sanctions: anyOf(chainalysisSanctions(provider), addressList('./frozen-addresses.json')),   // every list that binds you
  eligible: async (address, role) => db.mayUseEscrow(address),   // identity verified, of age, resident, not suspended
  openTotal: () => watcher.openTotal(),
  userOpenTotal: (userId) => watcher.userOpenTotal(db.walletOf(userId)),
  limits: { perUserPerDay: 30, userOpenMax, globalOpenMax, maxPayerDays: 60 },
  ledgerPath: 'relay.jsonl',
});

app.post('/relay', auth, async (req, res) => {
  try { res.json(await relay.send(req.body, { userId: req.user.id })); }
  catch (e) { res.status(400).json({ code: e.code, message: e.message }); }
});
```

The relayer refuses anything that is not a known call to the escrow or the token, anything not signed by the signed-in user, any payment whose terms differ from the order, any deal whose payer or payee is not eligible, any call touching a deal with a sanctioned party, and anything over the limits. It simulates every call before sending.

- **Eligibility** is checked when a deal opens, for both parties. It is not checked again later, so a user who loses eligibility can still finish their open deals.
- **Sanctions** are checked on every relayed call (opening, each action, timed release, pushes). If the screening itself fails, nothing is relayed. The parties keep their direct on-chain path; the relayer simply does not carry the transaction.
- **`maxPayerDays`** caps how long the payer alone can keep the payee waiting after a delivery: review period x (rejections + 1) + 14 days for the dispute. `Yenrail.schedule(terms)` gives the same number in the browser. Where a law fixes a payment deadline after delivery (60 days in Japan), keep this at or under it.

## 7. Confirm the payment (server)

Never trust the `dealId` the browser reports.

```js
const { ok, problems } = await pay.verify({ dealId, orderId, payer, payee, amount, fee, feeRecipient, status: ['funded'] });
if (ok) db.markPaid(orderId, dealId);
```

Better: let the watcher tell you. It reads `Opened` events and you find the order by `ref` (the hash of your order id). The reference alone proves nothing: anyone can open a deal on the contract with any reference and any terms. Mark the order paid only when the event's payer, payee, amount, fee and fee recipient are the order's and `bySignatures` is true (`pay.verify` above does the same from the deal id). `server/marketplace.cjs` also checks that the offer it had signed is the one that was used (`offerUsed`).

## 8. Delivery and review

- Seller delivers through your normal upload flow. Hash the delivered files and call `pay.deliver(dealId, hash)`. Check on your server that the upload is complete before you relay the delivery.
- Buyer sees `pay.state(dealId)`, which lists the actions available right now: `release`, `reject`, `dispute`, `proposeSplit`, and so on.
- `pay.mount('#deal', { dealId })` renders a minimal panel if you do not want to build your own.

## 9. Run the watcher

```js
const watcher = createWatcher({ reader: pay, provider, statePath, relay, notify, confirmations: 20, fromBlock, decimals });
setInterval(async () => {
  await watcher.poll();          // mirror new events
  await watcher.tick();          // reminders 3 days and 1 day before deadlines; settle after the review period
  await relay.speedUp();         // resend relayed transactions stuck for 3 minutes with higher fees
  for (const a of await watcher.check()) alert(a);   // books_mismatch, relayer_low, relayer_stuck, lagging, token_paused, payout_deferred, notice_failed
}, 60_000);
```

The watcher settles a deal after the review period only when both reminders reached the buyer. If they did not, it waits and raises an alert; the seller can always settle by themselves.

## 10. Fees

Fees accrue in the contract per recipient. Anyone can call `pushFees(recipient)`; the money only ever goes to the recipient.

## Direct payment instead of escrow

If your goods can be previewed and unlocked (audio, images, documents, access), you do not need the escrow at all.

1. The seller uploads the delivery to your server. You show the buyer a preview that cannot be used as the final product (watermarked, lower quality, or partial).
2. The buyer asks for changes or pays. Paying is `pay.payDirect({ orderId, payee, amount, fee, feeRecipient })`: the buyer signs the token's own EIP-3009 transfers, one to the seller and one to you for the fee.
3. Your relay endpoint carries those transfers only if they match the order: give `createRelay` an `expectedTransfer(userId, { from, to, value, nonce })` that returns `{ role: 'payee' }`, `{ role: 'fee' }`, or `null`.
4. Your server calls `pay.verifyDirect({ txHashes, payer, payee, amount, fee, feeRecipient, confirmations })`, marks the order paid, and unlocks the full delivery.

Nothing is held by you or by any contract of yours at any point, so there is nothing to audit, freeze, or reconcile. What you give up: a buyer can walk away without paying after seeing the preview. Set a payment deadline on the order, and take a deposit with the same `payDirect` call if the work is large.

Sanctions screening and `eligible` apply to direct payments exactly as they do to the escrow. The token must support EIP-3009 (USDC, JPYC); for other tokens the buyer sends an ordinary transfer from their wallet and you verify it the same way.

## Failure modes to plan for

| Situation | What happens | What you do |
|---|---|---|
| Relayer down or out of gas | users cannot act through you | they can send every action from their own wallet; keep the gas balance alert on |
| Token paused by its issuer | nothing moves; deals settle into deferred payouts | wait; call `pushPayout` for each recipient once lifted |
| A party frozen by the issuer | their payout is deferred; the other party is paid | nothing; anyone can `pushPayout` later |
| Your database lost | funds are unaffected | rebuild from events with `watcher.rebuild()` |
| Books do not match | `check()` returns `books_mismatch` | stop relaying new payments and investigate; the contract cannot be paused, so this is your only brake |

## Languages

Error codes (`e.code`) are stable. Messages are English by default; set `Yenrail.locale = 'ja'` for Japanese, or pass your own `labels` for the UI parts.
