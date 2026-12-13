# Security

Bugs that cannot cost anyone money: open an issue. Anything that could lose or lock funds: report it privately, as below.

## Reporting a vulnerability

Please report privately through GitHub's "Report a vulnerability" button on the Security tab of this repository. Do not open a public issue for anything that could put funds at risk.

Include, if you can: the affected function, a minimal reproduction (a failing Hardhat test is ideal), and the impact you expect.

## Scope

- The contracts: `ServiceEscrow`, `EscrowFactory`, `PaySplitter`, `Subscriptions`, `CoinPay`
- `sdk/yenrail.js` and the pages that sign or show money: `wallet/`, `register/`, `dashboard/`, `console/`
- Everything under `server/`: above all whatever decides that a payment was made (`checkout.cjs`, `coin-checkout.cjs`), the relays, and the hosted service's sign-in
- The plugins and clients under `plugins/` and `examples/`

Contracts under `contracts/test/` are test doubles and out of scope.

## What we already know

See "Known limitations" in the README, the residual risks in [docs/THREAT_MODEL.md](docs/THREAT_MODEL.md), and what the maintainers' own reviews found and left in [docs/REVIEW-2026-12.md](docs/REVIEW-2026-12.md).

## How the code is checked

- What the contract must do, rule by rule: [docs/SPEC.md](docs/SPEC.md)
- Unit, integration, and randomised tests: `npx hardhat test`
- Coverage with floors that fail CI: `npx hardhat coverage && node scripts/check-coverage.cjs`
- End-to-end scenarios, including forks with real token contracts: `scripts/run-all.cjs`
- Mutation testing: `scripts/mutation-test.cjs`
- Static analysis: Slither, with every suppression justified inline
