# Review scope

What to read first when reviewing this code, in the order it is meant to be used with real funds.

## In scope

| Order | Contract | Lines (code) | Used for |
|---|---|---|---|
| 1 | `contracts/ServiceEscrow.sol` | 416 | Escrow for a service: open by signatures (EIP-712 offer + EIP-3009 `receiveWithAuthorization`), deliver, review, revisions, refunds, splits, the project fee |
| 1 | `contracts/EscrowFactory.sol` | 16 | Deterministic CREATE2 deployment of an escrow per (token, cap, project fee) |
| 2 | `contracts/PaySplitter.sol` | 81 | One-signature shop payment that sends a fixed fee and the rest in the same transaction |
| 3 | `contracts/Subscriptions.sol` | 149 | Recurring payments, one mandate signature |
| 4 | `contracts/CoinPay.sol` | 59 | Payment in other tokens at a quoted amount |

Compiler 0.8.28, OpenZeppelin 5 (`SafeERC20`, `ReentrancyGuard`, `EIP712`, `SignatureChecker`). No proxies, no owner, no upgrade.

Out of scope: `contracts/test/` (test doubles), `contracts/experimental/` (not for use).

## The properties that must hold

From [SPEC.md](SPEC.md) §7 and [THREAT_MODEL.md](THREAT_MODEL.md):

1. Nobody but a deal's parties, and the clock, can move its funds. No function takes an operator's word.
2. Funds leave only to the deal's payer, payee, fee recipient, or the project's fee recipient fixed at deployment (at most `projectFee` per deal, out of the deal's fee, proportional to what the payee receives). On Polygon, an escrow for JPYC cannot be constructed without the project's address and at least 1 JPYC (`test/project-fee-polygon.cjs`, `npm run test:polygon`).
3. The sum held equals the sum of open deals plus fees and payouts owed.
4. A signature is usable once and only for the terms it names (the token nonce of the payment is the offer's digest).
5. A token that blocks a transfer to one party cannot lock the other party's money (`feesOwed`, `pushPayout`).

## Assumptions to check

- JPYC on Polygon (EIP-3009, 18 decimals, can freeze addresses). A frozen payee must not block the payer's refund.
- Smart-contract wallets sign through EIP-1271.
- The relayer is untrusted: it can delay or drop, not change terms.

## How it is tested today

`npx hardhat test` (unit, integration, randomised), `npx hardhat coverage` with floors (`scripts/check-coverage.cjs`), `scripts/mutation-test.cjs`, forks with real token contracts (`scripts/run-all.cjs`), Slither in CI (`--fail-medium`, suppressions justified inline). Results kept in `reports/`.

## Already reviewed in house

[REVIEW-2026-12.md](REVIEW-2026-12.md): what we found and fixed ourselves. Please do not take it as a reason to look less.

## Known limitations

See README "Known limitations" and the residual risks in THREAT_MODEL.md.
