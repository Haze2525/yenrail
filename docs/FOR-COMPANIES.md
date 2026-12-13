# Evaluating Yenrail for your company

For the people who decide whether to adopt it: product, engineering, security, finance, and legal. Each section stands on its own. Japanese: [FOR-COMPANIES.ja.md](FOR-COMPANIES.ja.md).

## In three lines

- Buyers pay in a stablecoin (USDC, JPYC, or another plain ERC-20). The money waits in a contract until the work is accepted or the review period runs out, then goes to the seller, and your fee to you.
- You never hold the money and cannot move it. Neither can the authors of this software. There is no admin key anywhere.
- You add it to your site with a JavaScript SDK, one relay endpoint, and one background loop.

## Taking only the shop checkout (direct payments)

No escrow: the buyer pays the shop's wallet directly, and you run no contract of your own. What a review asks, and where the answer is:

| Question | Answer | Where |
|---|---|---|
| Can our PHP, Java or .NET system use it? | Run the standalone server and make invoices over HTTP; no Node code to write | `npx yenrail serve`, [API.md](API.md), [openapi.json](openapi.json) |
| Refunds? | Yes. The server prepares a transfer to the original payer for at most what was paid; the shop's wallet signs it. A server key cannot send one | [API.md](API.md), Refunds |
| Safe retries? | A POST with `Idempotency-Key` is done once | [API.md](API.md) |
| Missed notices? | Kept in the store until the endpoint answers, retried across restarts, and readable as a list | [API.md](API.md), Events |
| Availability? | Two servers on PostgreSQL (one stands by and takes over). An outage moves no money; payments made meanwhile are picked up at the next start | [OPERATIONS.md](OPERATIONS.md) |
| Monitoring? | Liveness, readiness, a detailed health call, Prometheus metrics, notices for a store that disagrees with the chain and a low gas wallet | [API.md](API.md), Health |
| Personal data? | No names, emails, addresses or IPs are kept; an address per order hides one buyer's purchases from another | [PRIVACY.md](PRIVACY.md) |
| Japan: invoices, accounting, law, security questionnaire | [ACCOUNTING.ja.md](ACCOUNTING.ja.md), [LEGAL.ja.md](LEGAL.ja.md), [SECURITY-CHECKSHEET.ja.md](SECURITY-CHECKSHEET.ja.md) | |

What is out of scope: [SECURITY-CHECKSHEET.ja.md](SECURITY-CHECKSHEET.ja.md), section 6.

## What it changes for you

| | Card payments with you holding funds | Yenrail |
|---|---|---|
| Customer money on your balance sheet | yes, until you pay out | no |
| Chargebacks | possible for months | none; refunds happen by the rules both parties signed |
| Payout to sellers | your payout schedule and bank transfers | in the same transaction that closes the deal |
| Cost per deal | a percentage of the amount | gas only, paid by you as relayer (about 500,000 gas for a full deal; see [GAS.md](GAS.md)); does not grow with the amount |
| Buyers and sellers need | a card / a bank account | a wallet holding the token; no gas of their own |
| If your company stops operating | funds held by you must be wound down | deals keep working; every party can act directly on chain |

The last row is also your vendor risk on us: the contracts have no owner and no upgrade, the license is Apache-2.0, and the SDK has no dependencies. If this project stops, what you deployed keeps running unchanged.

## What has been checked, and what has not

| Check | Status |
|---|---|
| Automated tests (contract, signatures, SDK, relayer, watcher, smart wallets, hostile tokens) | passing in CI on every commit |
| Line and statement coverage of `ServiceEscrow.sol` | 100% (branches 99.5%; the one missing branch is unreachable) |
| Randomised operation sequences | funds conserved after every step; no gain for outsiders or the relayer; no funds left stuck |
| Mutation testing (bugs injected on purpose) | every injected bug caught |
| End-to-end scenarios against the real JPYC, USDC and USDT contracts (local forks of the live chains) | all applicable scenarios pass |
| Static analysis (Slither) | no high or medium findings |
| Written specification and threat model | [SPEC.md](SPEC.md), [THREAT_MODEL.md](THREAT_MODEL.md) |
| **Deployment on a mainnet holding real value** | **not yet** (testnets only) |
| Formal verification | not done |
| Bug bounty | not yet |


## What stays with you

| Area | Your part | Help in this repository |
|---|---|---|
| Legal | whether operating a relayer and accepting the token is regulated where you and your users are | [LEGAL.md](LEGAL.md) lists the questions |
| Who may pay and be paid | identity, age, residence, suspension | `eligible` hook in the relayer |
| Sanctions | the lists that bind you | screening on every relayed call, fails closed |
| Limits | how much may be open at once, per user and in total | `limits` in the relayer |
| Customer support | explaining deadlines, rejections, splits | `Yenrail.schedule()` gives the days; `pay.mount()` shows the state |
| Bookkeeping and tax | classification of the token, your fee income, gas spent | `journal()` and `toCsv()`; [OPERATIONS.md](OPERATIONS.md) "Bookkeeping" |
| Operations | relayer key, RPC providers, alerts | [OPERATIONS.md](OPERATIONS.md) |

## Security questions procurement will ask

**Who can move customer funds?** Only the rules in the contract, triggered by the parties' own signatures or by the clock. Funds can go only to that deal's payer, payee, or fee recipient (the project's own fee, fixed in the contract, comes out of that fee). ([SPEC.md](SPEC.md) §7)

**What happens if your server is compromised?** An attacker gets the relayer key, which holds gas money only. They can refuse to relay or spend the gas. They cannot change what users signed or send funds anywhere. Users can still act from their own wallets.

**What happens if a bug is found in the contract?** It cannot be paused or changed. You stop opening new deals, deploy a fixed version next to it, and the open deals are closed by their parties. Your exposure is capped by the open-total limit you set. ([OPERATIONS.md](OPERATIONS.md))

**What personal data is on chain?** Wallet addresses, amounts, times, and hashes (of your order id and of the delivered files). Never names, e-mail addresses, or files. On-chain data is public and permanent; tell your users.

**Can the token issuer interfere?** The issuer can freeze addresses or pause the token, as with any regulated stablecoin. A frozen party's payout is recorded and paid later; it does not block the other party. ([THREAT_MODEL.md](THREAT_MODEL.md))

**What does it depend on?** On chain: OpenZeppelin Contracts. The browser SDK: nothing. The reference servers: ethers. Contract addresses are derived from the exact bytecode, so anyone can check that a deployment matches a given commit.

**How are vulnerabilities reported and fixed?** [SECURITY.md](../SECURITY.md) and [VERSIONING.md](VERSIONING.md).

## A path to production

1. **Try it** on a testnet with the demo (`node scripts/demo-server.cjs`) and the integration guide.
2. **Legal review** in your jurisdiction, with [LEGAL.md](LEGAL.md) as the agenda.
3. **Read** the open issues and [REVIEW-2026-12.md](REVIEW-2026-12.md) for the commit you will deploy.
4. **Pilot** on a mainnet with a low per-deal cap (`MAX` at deployment) and a low open total (`limits.globalOpenMax`), with eligible users you know.
5. **Widen** the limits as the books stay balanced (`reconcile()`) and the alerts stay quiet.

Or start without the escrow: if what you sell can be previewed and unlocked (audio, images, documents), the direct payment mode moves the token straight from buyer to seller and fee to you, with no contract of yours involved and nothing to audit on your side. See [INTEGRATION.md](INTEGRATION.md).
