# Threat model

What each actor can and cannot do, and what is left as residual risk. Statements marked **(tested)** are pinned by a test or a mutation in this repository.

## Assets

- Tokens held by a `ServiceEscrow` contract for open deals, accrued fees (`feesOwed`), and deferred payouts (`payoutsOwed`).
- The integrity of a deal's terms and state.

## Invariants

1. `token.balanceOf(escrow) == sum(open deal amounts) + sum(feesOwed) + sum(payoutsOwed)` after every transaction. **(tested: fuzz, reconcile)**
2a. Whoever sends a transaction cannot change its outcome by choosing the gas: a transfer that fails for lack of gas reverts the whole transaction. **(tested: test/hardening.cjs, splitter, subscriptions, coin-checkout)**
2. Funds leave only to that deal's payer, payee, or fee recipient, or the project's fee recipient fixed at deployment (at most `projectFee` per deal, out of the deal's fee). On Polygon, an escrow for JPYC cannot be constructed without the project's address and at least 1 JPYC. **(tested: fuzz, mutation; project fee: test/project-fee.cjs, test/project-fee-polygon.cjs)**
3. A deal closes exactly once, and `toPayee + toPayer + fee == amount`. **(tested)**
4. Terms cannot change after opening. **(tested)**
5. Every open deal can eventually be closed by a party or by anyone after the clock runs out, without the relayer. **(tested: fuzz "no stuck funds")**

## Actors

### Relayer (the platform's server)

- Can: deliver a signed message, or not deliver it; choose the order of messages it holds.
- Cannot: alter terms, amounts, parties, or actions **(tested)**; replay a used signature **(tested)**; use a signature on another deal, another contract, or another chain **(tested)**; take funds **(tested)**.
- Residual: censorship. Mitigation: every action has a direct, non-relayed path **(tested)**; `releaseAfterReview`, `pushFees`, `pushPayout` are callable by anyone.
- Gas: a transfer that fails for lack of gas reverts the whole transaction (invariant 2a), so a relayer cannot turn a payout into a deferred one by choosing the gas. The check compares what is left with 1/64 of what there was; a token behind a proxy leaves a little more than that, but then too little to finish the transaction, which reverts as well.

### Payer

- Can: cancel before the payee accepts; release; reject a limited number of times within the review period; extend the delivery deadline; dispute once after rejections are used up (extends the review period by 14 days); reclaim after a missed delivery deadline; propose or accept a split.
- Cannot: take funds back after delivery without the payee's signature or a missed deadline **(tested)**; reject after the review period **(tested)**; reject more times than agreed **(tested)**.
- Residual: a payer who never responds simply lets the review period run out; the payee is paid by `releaseAfterReview`.

### Payee

- Can: accept; deliver before the deadline; refund in full at any time; propose or accept a split.
- Cannot: be paid without delivering and either the payer's release or the review period passing **(tested)**; deliver after the deadline **(tested)**.
- Residual: the delivery hash only proves which bytes were declared, not their quality. Quality disputes are settled by the rejection, revision, and split rules, or by time.

### Fee recipient

- Receives a fee proportional to what the payee receives; nothing on full refunds **(tested)**. Has no other power. (The project's fee fixed at deployment is separate: it is owed on every funded deal and is not returned with a refund.)

### Third parties

- Cannot affect any deal **(tested)**. Can call the permissionless functions, which only move funds to their rightful owner **(tested)**.

### Token issuer

- Whatever the token allows: freeze an address, pause all transfers, upgrade the token.
- Effect of freezing a party: payouts to that party are deferred and recorded; the other party's payout and the deal's settlement proceed **(tested)**.
- Effect of freezing the escrow contract or pausing the token: nothing can move until it is lifted; no funds are lost or reassigned **(tested on forks with the real JPYC and USDC admin roles)**.
- Residual: an issuer can freeze the escrow address and strand every open deal for that token. One contract per token and per cap limits the blast radius.

### Hostile or non-standard token

- Fee-on-transfer and rebasing tokens are rejected at funding by a balance-delta check **(tested)**.
- A token that re-enters during a payout cannot enter any state-changing function **(tested)**. A token that reverts during payout only defers that payout **(tested)**.
- Tokens that return no value on `transfer` (USDT-style) are handled by SafeERC20 on the way in and by a tolerant return check on the way out. Tested with a mock and on a fork with the real mainnet USDT contract. Note that USDT freezes only the sending side, so a frozen payee still receives.

### Smart-contract wallets

- ERC-1271 signatures are accepted for offers, payments, and actions **(tested)**. The actor's address is part of the signed action.
- Residual: a wallet whose `isValidSignature` accepts the same raw signature for several wallets of one owner is that wallet's weakness; here it is limited because the actor must also be a party to the deal.

## Signatures

| Message | Signed by | Bound to | Replay protection |
|---|---|---|---|
| Offer | payee | payer, all terms, deadline, this contract, this chain | digest can open one deal only |
| EIP-3009 authorization | payer | amount, this contract as recipient, nonce = offer digest | token-side nonce; only the recipient can submit |
| Payment (allowance path) | payer | offer digest, deadline, this contract, this chain | offer digest single-use; payer can void |
| Action | payer or payee | deal id, action, argument, actor, nonce, deadline | per-deal, per-actor nonce |

## Subscriptions (contracts/Subscriptions.sol)

- A collector (anyone) can only move `amount` per period, inside the period's window, from the payer to the payee and the fee recipient the payer signed. The plan's id is the hash of every field, so changing any of them makes a plan with no mandate.
- The allowance from the permit covers every period of the plan by default, added to what the buyer already allows the contract (a permit replaces an allowance; replacing it would starve the buyer's other subscriptions). It is spendable only by the Subscriptions contract, and the contract spends it only under a signed mandate. A bug in the contract would expose the whole allowance; `allowancePeriods` caps it, at the cost of the buyer renewing before the cap runs out (no renewal flow yet: periods past the cap are missed). A cancelled plan's unused allowance stays with the contract until the buyer resets it at the token.
- The canceller (the shop's gas wallet) can end a plan and nothing else. A stolen gas wallet can cancel subscriptions; it cannot collect to itself.
- A mandate is single-use per plan; a cancelled plan cannot be begun again.
- Missed periods are never charged late, so a collector that stops running loses the shop money, not the buyer.

## Receiving addresses (server/receiving.cjs)

- The server holds an xpub, which cannot spend but lists every address and so every sale. Leaking it leaks the sales ledger, not the money.
- Sweeping links the swept addresses on chain. See docs/PRIVACY.md.

## Servers (checkout, subscriptions, hosted)

- **Who names the fee.** PaySplitter and CoinPay carry whatever fee and fee recipient the payer signed or sent: the
  contracts cannot know a shop's fee. A server that marks an invoice paid must therefore check the fee as well as the
  reference, payee, token and amount, or a payer names themselves and takes the payment back as a "fee". The checkouts
  do **(tested: test/audit-2026-12.cjs)**. Anything else that reads `Paid` events must do the same.
- **Hosted sign-in.** Adding or removing a passkey needs a passkey from the last 5 minutes, like changing the wallet: a
  copied cookie cannot add its holder's own passkey **(tested)**.

- **Guessing and flooding.** The public POST routes (paying, subscribing, sign-in, invitations) are limited per client
  (120 a minute by default; `rateLimit`, `trustProxy` behind a proxy). Request bodies are capped. API keys are compared
  in constant time.
- **Stolen cookie.** The session cookie is HttpOnly and SameSite=Strict, and the console sends a custom header on every
  call. Changing the wallet or the receiving key, and deleting a user, need a passkey from the last 5 minutes.
- **A changed or broken store.** The chain is the record that counts. `checkout.api.verify()` (`GET /v1/verify`) reads
  every invoice the store calls paid back from its own transaction, puts back payments the store missed, and reports a
  second payment carrying one invoice's reference. Run it before handing over anything costly, and on a schedule.
- **Crash while writing.** The file store writes a new file, flushes it to disk, then renames it over the old one, so
  a power cut leaves one whole file.

## Out of scope

- Compromise of a user's key or wallet.
- Off-chain order data. Use `verify()` on the server; never trust the deal id reported by a browser.
- Legal classification of the service in any jurisdiction.
