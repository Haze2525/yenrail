# Versions and what stays stable

## Two kinds of version

| | Versioned by | Changes after release |
|---|---|---|
| Contracts (`ServiceEscrow`, `EscrowFactory`) | the EIP-712 domain version (`1`) and the deployed address | never. A deployed contract runs as it is for as long as the chain exists |
| SDK and reference servers (`sdk/`, `server/`) | the package version (Semantic Versioning) | patch and minor releases are compatible; a major release says what to change |

A new contract version means a new EIP-712 version, a new deployment, and new addresses. Deals already open on the old deployment finish under the old rules. The SDK keeps supporting every contract version it has ever shipped with, so you never have to move open deals.

## What a minor or patch release will not change

- Error codes (`e.code`) in the SDK and the relayer. New codes may be added.
- Field names of what the SDK returns (`getDeal`, `state`, `verify`, `trace`, `reconcile`, `journal`). New fields may be added.
- The meaning of the `kind` values in `journal()`. New kinds may be added; treat unknown kinds as "not money for me" until you have read the changelog.
- Alert codes from the watcher. New codes may be added.
- The relay ledger's `result` values. New values may be added.

Messages (`e.message`) and UI labels may change in any release; match on codes, not text.

## Before 1.0

Until 1.0.0 the SDK and servers may change in a minor release, with every change listed in [CHANGELOG.md](../CHANGELOG.md). The contracts are not deployed to any mainnet before an independent audit.

## Security fixes

- SDK and servers: a patch release, announced in a GitHub security advisory.
- Contracts: a new version deployed next to the old one, the advisory, and the steps in [OPERATIONS.md](OPERATIONS.md) ("If a flaw is found in the contract"). Nobody, including the authors, can change or pause a deployed contract.

## Supported environments

| | |
|---|---|
| Node.js (servers, SDK on the server) | 20 or later (CI runs 22; also run on 24). The servers need `ethers` 6 (a peer dependency) |
| Browsers (SDK) | current Chrome, Safari, Firefox, Edge; needs `BigInt` and `fetch` |
| Chains | EVM chains; token presets are verified for Ethereum, Optimism, Polygon, Base, Arbitrum and Polygon Amoy ([reports/tokens.md](../reports/tokens.md)) |
| Tokens | ERC-20 without transfer fees or rebasing; EIP-3009 for one-signature payment (USDC, JPYC) |
