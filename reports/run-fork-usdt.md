# End-to-end scenarios: fork with the real USDT (Ethereum at block 26571504, on a local chain)

**Amounts are in USDT (6 decimals).** Scenarios and numbers are the same as in the JPYC run. Token: the real USDT contract `0xdAC17F958D2ee523a2206206994597C13D831ec7`, code and state as on chain. Test balances were minted inside the fork. **Nothing was sent to the real network.**

Escrow contract: `0x3409699FFd2c2D30C18973956a2C00a291b94D92` (cap 100,000 per deal), chain 1. Amounts are in token units.

## 1. Happy path: offer, payment, delivery, release: passed

The fee of 500 is credited in the contract and pushed to the platform later (see the fee scenario).

Trace of deal 1:

| Time | Event | Actor | Sent by | Details |
|---|---|---|---|---|
| 2026-12-06 13:38 | funded | payer | relayer | amount 10,000 (fee 500), payee payee, opened by signatures |
| 2026-12-06 13:38 | delivery declared | payee | relayer | delivery hash 0x960174544e08ed1f… |
| 2026-12-06 13:38 | released | payer | relayer |  |
| 2026-12-06 13:38 | paid out | — | relayer | payee 9,500, payer 0, fee 500 (released) |

## 2. Payer does nothing: delivery, review period (14 days) passes, the relayer settles: passed

Settling before the period ends fails (too_early).

Trace of deal 2:

| Time | Event | Actor | Sent by | Details |
|---|---|---|---|---|
| 2026-12-06 13:38 | funded | payer | relayer | amount 10,000 (fee 500), payee payee, opened by signatures |
| 2026-12-06 13:38 | delivery declared | payee | relayer | delivery hash 0xaac422869574fd72… |
| 2026-12-20 13:38 | paid out | — | relayer | payee 9,500, payer 0, fee 500 (review-timeout) |

## 3. Two rejections, third delivery, release: passed

A third rejection fails (no_rejects_left).

Trace of deal 3:

| Time | Event | Actor | Sent by | Details |
|---|---|---|---|---|
| 2026-12-20 13:38 | funded | payer | relayer | amount 10,000 (fee 500), payee payee, opened by signatures |
| 2026-12-20 13:38 | delivery declared | payee | relayer | delivery hash 0x0984d5efd47d9915… |
| 2026-12-20 13:38 | rejected | payer | relayer |  |
| 2026-12-20 13:38 | delivery declared | payee | relayer | delivery hash 0xf9446b8e937d86f0… |
| 2026-12-20 13:38 | rejected | payer | relayer |  |
| 2026-12-20 13:38 | delivery declared | payee | relayer | delivery hash 0xec97b8914cfb6741… |
| 2026-12-20 13:38 | released | payer | relayer |  |
| 2026-12-20 13:38 | paid out | — | relayer | payee 9,500, payer 0, fee 500 (released) |

## 4. Rejections used up, dispute (14 more days), then paid to the payee by time: passed

Only one dispute (the second: dispute_unavailable). It cannot settle at the original deadline (too_early); it settles after the extended one.

Trace of deal 4:

| Time | Event | Actor | Sent by | Details |
|---|---|---|---|---|
| 2026-12-20 13:38 | funded | payer | relayer | amount 10,000 (fee 500), payee payee, opened by signatures |
| 2026-12-20 13:38 | delivery declared | payee | relayer | delivery hash 0x0984d5efd47d9915… |
| 2026-12-20 13:38 | disputed | payer | relayer |  |
| 2027-01-17 13:38 | paid out | — | relayer | payee 9,500, payer 0, fee 500 (review-timeout) |

## 5. No delivery: deadline passes, the payer takes everything back: passed

No reclaim before the deadline (too_early). No delivery after the deadline (too_late). The fee is 0.

Trace of deal 5:

| Time | Event | Actor | Sent by | Details |
|---|---|---|---|---|
| 2027-01-17 13:38 | funded | payer | relayer | amount 10,000 (fee 500), payee payee, opened by signatures |
| 2027-02-01 13:38 | reclaimed | payer | relayer |  |
| 2027-02-01 13:38 | paid out | — | relayer | payee 0, payer 10,000, fee 0 (reclaimed) |

## 6. Running late: the payer extends the deadline, delivery, release: passed

The deadline can only move forward (bad_params).

Trace of deal 6:

| Time | Event | Actor | Sent by | Details |
|---|---|---|---|---|
| 2027-02-01 13:38 | funded | payer | relayer | amount 10,000 (fee 500), payee payee, opened by signatures |
| 2027-02-16 13:38 | deadline extended | payer | relayer | new deadline 2027-02-23 |
| 2027-02-16 13:38 | delivery declared | payee | relayer | delivery hash 0x14502d3ab34ae28d… |
| 2027-02-16 13:39 | released | payer | relayer |  |
| 2027-02-16 13:39 | paid out | — | relayer | payee 9,500, payer 0, fee 500 (released) |

## 7. Payee declines (refund in full): passed

Trace of deal 7:

| Time | Event | Actor | Sent by | Details |
|---|---|---|---|---|
| 2027-02-16 13:39 | funded | payer | relayer | amount 10,000 (fee 500), payee payee, opened by signatures |
| 2027-02-16 13:39 | refunded in full | payee | relayer |  |
| 2027-02-16 13:39 | paid out | — | relayer | payee 0, payer 10,000, fee 0 (refunded) |

## 8. Settlement: the payer proposes 6,000 to the payee, the payee accepts: passed

The proposer cannot accept their own proposal (no_matching_proposal). The fee follows the payee's share (500 x 60% = 300).

Trace of deal 8:

| Time | Event | Actor | Sent by | Details |
|---|---|---|---|---|
| 2027-02-16 13:39 | funded | payer | relayer | amount 10,000 (fee 500), payee payee, opened by signatures |
| 2027-02-16 13:39 | delivery declared | payee | relayer | delivery hash 0x71201fb5dacf2606… |
| 2027-02-16 13:39 | split proposed | payer | relayer | 6,000 to the payee |
| 2027-02-16 13:39 | split accepted | payee | relayer | 6,000 to the payee |
| 2027-02-16 13:39 | paid out | — | relayer | payee 5,700, payer 4,000, fee 300 (split) |

## 9. Counter-proposals: payee asks 9,000, payer offers 3,000, payee accepts 3,000: passed

The overwritten amount can no longer be accepted (no_matching_proposal).

Trace of deal 9:

| Time | Event | Actor | Sent by | Details |
|---|---|---|---|---|
| 2027-02-16 13:39 | funded | payer | relayer | amount 10,000 (fee 500), payee payee, opened by signatures |
| 2027-02-16 13:39 | split proposed | payee | relayer | 9,000 to the payee |
| 2027-02-16 13:39 | split proposed | payer | relayer | 3,000 to the payee |
| 2027-02-16 13:39 | split accepted | payee | relayer | 3,000 to the payee |
| 2027-02-16 13:39 | paid out | — | relayer | payee 2,850, payer 7,000, fee 150 (split) |

## 10. Reserved payment: sign with no balance, funds arrive later, the relayer submits the payment: passed

While the balance is short, submitting fails (rpc_error). Once it arrives, the payment goes through without the payer coming back.

Trace of deal 10:

| Time | Event | Actor | Sent by | Details |
|---|---|---|---|---|
| 2027-02-16 13:39 | funded | outsider | relayer | amount 10,000 (fee 500), payee payee 2, opened by signatures |
| 2027-02-16 13:39 | delivery declared | payee 2 | relayer | delivery hash 0x7521d1cadbcfa91e… |
| 2027-02-16 13:39 | released | outsider | relayer |  |
| 2027-02-16 13:39 | paid out | — | relayer | payee 9,500, payer 0, fee 500 (released) |

## 11. Reserved payment cancelled: sign, cancel, and funds arriving later are not taken: passed

After cancelling, submitting fails (already_used).

## 12. No relayer (own gas): approve, fund, accept, deliver, release: passed

Everything still works with the platform's server down.

Trace of deal 11:

| Time | Event | Actor | Sent by | Details |
|---|---|---|---|---|
| 2027-02-16 13:39 | funded | payer | payer | amount 10,000 (fee 500), payee payee, sent directly |
| 2027-02-16 13:39 | accepted | payee | payee |  |
| 2027-02-16 13:39 | delivery declared | payee | payee | delivery hash 0x6a3eb71b686ed84d… |
| 2027-02-16 13:39 | released | payer | payer |  |
| 2027-02-16 13:39 | paid out | — | payer | payee 9,500, payer 0, fee 500 (released) |

## 13. Payer withdraws before the payee accepts (direct path): passed

Delivery cannot be declared before accepting (wrong_status).

Trace of deal 12:

| Time | Event | Actor | Sent by | Details |
|---|---|---|---|---|
| 2027-02-16 13:39 | funded | payer | payer | amount 10,000 (fee 500), payee payee, sent directly |
| 2027-02-16 13:39 | cancelled | payer | payer |  |
| 2027-02-16 13:39 | paid out | — | payer | payee 0, payer 10,000, fee 0 (cancelled) |

## 14. Extra charge: a second deal (3,000) for the same order: passed

Server-side verify: match.

Trace of deal 13:

| Time | Event | Actor | Sent by | Details |
|---|---|---|---|---|
| 2027-02-16 13:39 | funded | payer | relayer | amount 10,000 (fee 500), payee payee, opened by signatures |
| 2027-02-16 13:39 | delivery declared | payee | relayer | delivery hash 0xb8e2054f8a912367… |
| 2027-02-16 13:39 | released | payer | relayer |  |
| 2027-02-16 13:39 | paid out | — | relayer | payee 9,500, payer 0, fee 500 (released) |

Trace of deal 14:

| Time | Event | Actor | Sent by | Details |
|---|---|---|---|---|
| 2027-02-16 13:39 | funded | payer | relayer | amount 3,000 (fee 150), payee payee, opened by signatures |
| 2027-02-16 13:39 | delivery declared | payee | relayer | delivery hash 0xab40eaa7e94700af… |
| 2027-02-16 13:39 | released | payer | relayer |  |
| 2027-02-16 13:39 | paid out | — | relayer | payee 2,850, payer 0, fee 150 (released) |

## 15. Attacks: the relayer alters terms, replays a signature; outsiders and the counterparty try to act. None pass: passed

Four altered terms (bad_signature, bad_signature, bad_signature, bad_signature), a replay (already_used), and five actions by outsiders or the counterparty (not_payer, not_payer, not_payee, not_payee, not_party) were all rejected.

Trace of deal 15:

| Time | Event | Actor | Sent by | Details |
|---|---|---|---|---|
| 2027-02-16 13:39 | funded | payer | relayer | amount 10,000 (fee 500), payee payee, opened by signatures |
| 2027-02-16 13:39 | refunded in full | payee | relayer |  |
| 2027-02-16 13:39 | paid out | — | relayer | payee 0, payer 10,000, fee 0 (refunded) |

## 16. Issuer pauses the token: the deal still settles, the payout is recorded, and it is pushed after the pause: passed

During the pause the release still goes through and the deal becomes "closed". The payee's 9,500 is recorded in the contract and cannot be pushed while paused (rpc_error). After the pause it reached the payee, with an outsider sending the transaction. (the real USDT pause authority was exercised inside the fork)

Trace of deal 16:

| Time | Event | Actor | Sent by | Details |
|---|---|---|---|---|
| 2027-02-16 13:39 | funded | payer | relayer | amount 10,000 (fee 500), payee payee, opened by signatures |
| 2027-02-16 13:39 | delivery declared | payee | relayer | delivery hash 0x2304e88f144ae931… |
| 2027-02-16 13:39 | released | payer | relayer |  |
| 2027-02-16 13:39 | paid out | — | relayer | payee 9,500, payer 0, fee 500 (released) |

## (not applicable) Payee frozen by the issuer: release goes through, the payee's share is recorded, and it is pushed once unfrozen

Not run for this token: its freeze stops only the sending side, not receiving.

## (not applicable) Split with a frozen payer: the payee is paid at once, only the payer's share is recorded

Not run for this token: its freeze stops only the sending side, not receiving.

## 17. Accrued fees pushed to the platform (anyone can send it; it only goes to the platform): passed

Pushed 5,100. A second push fails (nothing_to_push). An outsider sent the transaction; the platform received the money.

## 18. Amount edges: 1 unit, exactly the cap (100,000), cap + 1, zero fee: passed

One unit over the cap cannot open (bad_params).

Trace of deal 17:

| Time | Event | Actor | Sent by | Details |
|---|---|---|---|---|
| 2027-02-16 13:39 | funded | payer | relayer | amount 1 (fee 0), payee payee, opened by signatures |
| 2027-02-16 13:39 | released | payer | relayer |  |
| 2027-02-16 13:39 | paid out | — | relayer | payee 1, payer 0, fee 0 (released) |

Trace of deal 18:

| Time | Event | Actor | Sent by | Details |
|---|---|---|---|---|
| 2027-02-16 13:39 | funded | payer | relayer | amount 100,000 (fee 5,000), payee payee, opened by signatures |
| 2027-02-16 13:39 | released | payer | relayer |  |
| 2027-02-16 13:39 | paid out | — | relayer | payee 95,000, payer 0, fee 5,000 (released) |

## (not applicable) Payee's redemption transfer relayed (no gas for the payee; the sender on chain is still the payee's wallet)

Not run for this token: it has no EIP-3009 transfer.

## Books

- deals opened 18, still open 0
- contract balance 0 = open deals 0 + fees owed 0 + deferred payouts 0: balanced
- relayer's token balance 0, outsider's 0

**Result: 18 / 18 scenarios passed; books balance**
