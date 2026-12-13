# Specification of `ServiceEscrow`

The rules the contract enforces, written so that an auditor or an integrator can check the code against them line by line. Where this document and `contracts/ServiceEscrow.sol` disagree, the contract is what runs; please report the difference.

Times are block timestamps in seconds. "Open" below means the status is `Funded` or `Delivered`.

## 1. Fixed at deployment

| Item | Value |
|---|---|
| `token` | one ERC-20 per contract |
| `maxAmount` | largest single deal, in token units |
| EIP-712 domain | name `ServiceEscrow`, version `1`, the chain id, the contract address |

There is no owner, no admin role, no upgrade path, no pause, and no setting that can change after deployment.

## 2. Bounds on terms

A deal is created only if all of these hold (`_create`); otherwise `BadParams`.

| Field | Rule |
|---|---|
| payer | not zero; not the payee |
| `payee` | not zero; not the payer; not the contract |
| `feeRecipient` | not the contract; not zero if `fee > 0` |
| `amount` | `0 < amount <= maxAmount` |
| `fee` | `fee <= amount` |
| `deliverWithin` | `0 < deliverWithin <= 365 days` |
| `reviewPeriod` | `1 day <= reviewPeriod <= 30 days` |
| `revisionPeriod` | `<= 60 days`, and `>= 1 day` when `rejects > 0` |
| `rejects` | `<= 10` |
| `ref` | any `bytes32`; never used to move funds |

On creation: `deliverBy = now + deliverWithin`, `rejectsLeft = rejects`.

## 3. Opening a deal

| Function | Sent by | Consent of the payee | Payment | Starting status | Extra checks |
|---|---|---|---|---|---|
| `open(terms)` | the payer | later, with `accept` | `transferFrom(payer)` after an approval | `Offered` | |
| `openWithSignatures(...)` | anyone | the payee's offer signature | EIP-3009 `receiveWithAuthorization` with `nonce = offer digest` | `Funded` | `now <= offerDeadline`; offer digest unused; valid payee signature (EOA or ERC-1271) |
| `openWithAllowance(...)` | anyone | the payee's offer signature | `transferFrom(payer)`, authorised by the payer's signature over the offer digest | `Funded` | `now <= offerDeadline` and `now <= payDeadline`; offer digest unused and not voided by the payer; valid payee and payer signatures |

In every case the contract's balance must rise by exactly `amount`, or the call reverts with `UnsupportedToken` (this rejects fee-on-transfer and similar tokens). An offer digest opens one deal only.

`voidPayment(offerDigest)`: the sender marks their own payment signature for that offer as unusable. It has no other effect.

## 4. Actions

Each action can be sent by the party directly (`accept`, `cancel`, `markDelivered`, `release`, `reject`, `reclaim`, `refund`, `proposeSplit`, `acceptSplit`, `extendDeadline`, `dispute`) or signed and relayed through `actBySig`. Both paths run the same rule (`_act`). No action is possible on a deal whose status is `None` or `Closed` (`WrongStatus`).

| Action | Who | Allowed in | Time rule | Other rule | Effect |
|---|---|---|---|---|---|
| Accept | payee | `Offered` | `now <= deliverBy` | | status `Funded` |
| Cancel | payer | `Offered` | | | close: all to the payer (`cancelled`) |
| Deliver | payee | `Funded` | `now <= deliverBy` | | status `Delivered`; `deliveredAt = now`; `deliveryHash = arg` |
| Release | payer | open | | | close: all to the payee, fee to the fee recipient (`released`) |
| Reject | payer | `Delivered` | `now < reviewEndsAt` | `rejectsLeft > 0` | `rejectsLeft -= 1`; status `Funded`; `deliveredAt = 0`; `deliverBy = max(deliverBy, now + revisionPeriod)` |
| Reclaim | payer | `Funded` | `now > deliverBy` | | close: all to the payer (`reclaimed`) |
| Refund | payee | `Offered` or open | | | close: all to the payer (`refunded`) |
| ProposeSplit | payer or payee | open | | `arg <= amount` | records the proposer and the payee's gross share `arg`; replaces any earlier proposal |
| AcceptSplit | payer or payee | open | | a proposal exists, made by the other party, for exactly `arg` | close: payee's gross share `arg`, the rest to the payer (`split`) |
| Extend | payer | `Funded` | | `deliverBy < arg <= now + 365 days` | `deliverBy = arg` |
| Dispute | payer | `Delivered` | `now < reviewEndsAt` | `rejectsLeft == 0` and not disputed before | `disputed = true` (adds 14 days to the review period) |

`reviewEndsAt = deliveredAt + reviewPeriod + (disputed ? 14 days : 0)`, and 0 before any delivery.

Release from `Funded` (before any delivery) is allowed: a payer may pay early.

### Relayed actions (`actBySig`)

The signature covers `(id, act, arg, actor, nonce, deadline)` under the contract's EIP-712 domain. The call reverts unless `now <= deadline`, `nonce == nonces[id][actor]`, and the signature is valid for `actor` (EOA or ERC-1271). The nonce then increases by one. Nonces are per deal and per actor, so one party cannot invalidate the other's signatures.

## 5. Actions anyone may take

| Function | Allowed when | Effect |
|---|---|---|
| `releaseAfterReview(id)` | status `Delivered` and `now >= reviewEndsAt` | close: all to the payee (`review-timeout`) |
| `pushFees(recipient)` | `feesOwed[recipient] > 0` | sends it to `recipient` |
| `pushPayout(recipient)` | `payoutsOwed[recipient] > 0` | sends it to `recipient` |

The destination of these calls is fixed by the contract; the caller chooses only when.

## 6. Closing a deal

Every close goes through `_payout(payeeGross)`:

```
fee      = payeeGross == amount ? deal.fee : floor(deal.fee * payeeGross / amount)
toPayee  = payeeGross - fee
toPayer  = amount - payeeGross
```

| Close | `payeeGross` |
|---|---|
| released, review-timeout | `amount` |
| cancelled, reclaimed, refunded | 0 |
| split | the agreed `arg` |

Then: status `Closed` (first, before any transfer); `fee` is added to `feesOwed[feeRecipient]`; `toPayee` and `toPayer` are transferred. If the token refuses a transfer (frozen recipient, paused token, a `false` return), the amount is added to `payoutsOwed[recipient]` and `PayoutDeferred` is emitted instead of reverting, so one party's freeze cannot block the other.

`toPayee + toPayer + fee == amount` always.

## 7. Invariants

1. `token.balanceOf(escrow) == Σ open deal amounts + Σ feesOwed + Σ payoutsOwed`, where "open" here includes `Offered`.
2. Funds leave the contract only to a deal's payer, payee, or fee recipient, the project's fee recipient fixed at deployment, or through `pushFees` / `pushPayout` to the recorded recipient.
   The project fee (`projectRecipient`, `projectFee`, immutable, constructor arguments) is carved out of the deal's own fee: a deal's `fee` must be at least `projectFee`, and at close the project gets `projectFee` in full, however the deal closes (it is not returned with a refund). The deal's fee stays proportional to the payee's share: the payee's part of it pays the project first and the deal's fee recipient gets the rest; what the payee's part does not cover (`projectFee - min(fee paid by the payee, projectFee)`, the whole of it on a full refund) comes out of what returns to the payer. It never exceeds what returns: `projectFee <= fee <= amount`. What the payee signs and receives does not change. `Closed.fee` is everything the deal paid in fees, so `toPayee + toPayer + fee == amount`.
3. A deal closes at most once.
4. Terms cannot change after opening, except `deliverBy` (by `Extend` and by the revision floor after `Reject`) and the review period (by `Dispute`, once, by 14 days).
5. Every deal that is not closed can be closed without the relayer: `Offered` by the payer (`cancel`) or the payee (`refund`); `Funded` by the payee (`refund`), by the payer (`release`), or by the payer after `deliverBy` (`reclaim`); `Delivered` by anyone after `reviewEndsAt`.
6. The longest the payer alone can delay payment after the first delivery is `reviewPeriod x (rejects + 1) + 14 days`, plus whatever time the payee takes to redeliver.

Invariants 1 to 5 are checked after every step of randomised operation sequences in `test/fuzz.cjs`; see also [THREAT_MODEL.md](THREAT_MODEL.md).

## 8. Events

| Event | When |
|---|---|
| `Opened(id, ref, payer, payee, amount, feeRecipient, fee, bySignatures)` | a deal is created |
| `Schedule(id, deliverBy, reviewEndsAt, rejectsLeft)` | a deadline is set or moved |
| `Acted(id, act, actor, arg)` | any party action, before its effect |
| `Closed(id, toPayee, toPayer, fee, reason, caller)` | a deal closes; `reason` is a `bytes32` string |
| `PayoutDeferred(id, recipient, amount)` | the token refused a payout |
| `PayoutPushed(recipient, amount, caller)` / `FeesPushed(recipient, amount, caller)` | a recorded amount is sent |
| `PaymentVoided(payer, offer)` | a payment signature is voided |

Every movement of money can be rebuilt from these events alone (`journal()` and `reconcile()` in the SDK do this).

## 9. Errors

`BadParams`, `NotPayer`, `NotPayee`, `NotParty`, `WrongStatus`, `TooEarly`, `TooLate`, `NoRejectsLeft`, `NoMatchingProposal`, `UnsupportedToken`, `NothingToPush`, `Expired`, `BadSignature`, `BadNonce`, `AlreadyUsed`, `DisputeUnavailable`. The SDK maps each to a stable lower-case code (for example `not_payer`, `too_early`).
