# Contributing

Thank you for looking. Bug reports and ideas are welcome as issues. Reports that find a way to lose or lock funds are the most useful thing you can send (privately, see SECURITY.md).

## Before you send a change

- `npm ci`, then `npx hardhat test` (all of it) and `npx hardhat run scripts/run-all.cjs`.
- Types: `bash scripts/check-types.sh`.
- A change to `contracts/` needs a test that fails without it, and, for any new check, a matching entry in `scripts/mutation-test.cjs` so the check cannot be removed silently.
- A change to a language client in `examples/market/` should pass `node scripts/e2e-market-clients.cjs <language>` (most languages run in Docker).

## What will not be merged

- An owner, admin, upgrade path, pause, or arbiter in the escrow. Nobody but a deal's parties (and the clock) may move its funds.
- Anything that has the software hold other people's money, mix it, exchange currencies, or relay third parties' payments for a fee.
- Removing the sanctions screening hook from the reference relayer, or the mainnet guard (`ALLOW_MAINNET`).
- Changing the project fee of an escrow that is already deployed (it cannot be changed; a fork may deploy its own escrow without it).

## Security

Anything that could put funds at risk: report privately as [SECURITY.md](SECURITY.md) says. Do not open a public issue.

## Licence

Contributions are accepted under the Apache License 2.0 (see [LICENSE](LICENSE)), including its patent grant.
