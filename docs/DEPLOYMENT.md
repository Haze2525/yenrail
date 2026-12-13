# Deployment

**Start on a testnet.** The server refuses a mainnet unless `ALLOW_MAINNET=1`.

## What gets deployed

- `EscrowFactory` once per chain, through the deterministic deployment proxy `0x4e59b44847b379578588920cA78FbF26c0B4956C`.
- One `ServiceEscrow` per (token, per-deal cap), created by the factory with CREATE2.

Neither contract has an owner or any setting that can be changed after deployment. To raise a cap or fix a bug you deploy a new escrow next to the old one; open deals stay where they are and finish under the old rules.

## Addresses

Addresses depend only on the compiled bytecode, the token, and the cap, so the same build gives the same factory address on every chain that has the proxy. Any change to the source, compiler version, or compiler settings changes the addresses.

```
DRY_RUN=1 TOKEN=<token> MAX=<cap> npx hardhat run scripts/deploy.cjs --network <name>   # print addresses only
TOKEN=<token> MAX=<cap> npx hardhat run scripts/deploy.cjs --network <name>             # deploy
PROJECT_RECIPIENT=<address> PROJECT_FEE=1 TOKEN=<token> MAX=<cap> npx hardhat run scripts/deploy.cjs --network <name>   # with the project's 1 per deal, fixed for good
```

The script prints the SDK config, including `fromBlock`, and the commands to verify the source on a block explorer.

## Choosing the cap

`MAX` is the largest single deal, in token units. It is the only limit inside the contract. Total exposure is limited off-chain by the relayer's `globalOpenMax`; choose it as the amount you could make good if the contract turned out to have a flaw.

## Checklist before any deployment that will hold value

1. Read the open issues and `docs/REVIEW-2026-12.md` for the commit you deploy.
2. `npx hardhat test`, `scripts/run-all.cjs` locally and on a fork of the target chain with the target token, `scripts/mutation-test.cjs`, Slither.
3. `scripts/check-tokens.cjs` for the token's EIP-712 name, version, and decimals.
4. Confirm the token's behaviour: EIP-3009 or allowance path, freeze and pause powers, upgradeability, issuer terms of use.
5. Source verified on the explorer for both contracts.
6. Relayer key separate from any treasury key, funded with gas only, with a balance alert.
7. Watcher running with `confirmations` suited to the chain, and alerts wired to a person.
8. Legal review for your jurisdiction.
