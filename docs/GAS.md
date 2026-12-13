# Gas

Measured with hardhat-gas-reporter on a local chain against the mock tokens (Solidity 0.8.28, optimizer 200 runs, Cancun). Real tokens add their own transfer cost; USDC and JPYC are proxied and cost somewhat more per transfer.

```
REPORT_GAS=true npx hardhat test test/escrow.cjs test/signatures.cjs test/allowance.cjs
```

| Call | Average gas | Who normally pays |
|---|---|---|
| `openWithSignatures` (EIP-3009) | 318,000 | relayer |
| `openWithAllowance` | 289,000 | relayer |
| `open` (direct) | 249,000 | payer |
| `accept` | 36,000 | payee |
| `markDelivered` | 60,000 | payee |
| `release` | 109,000 | payer |
| `releaseAfterReview` | 105,000 | anyone |
| `reject` | 41,000 | payer |
| `dispute` | 41,000 | payer |
| `extendDeadline` | 39,000 | payer |
| `refund` | 65,000 | payee |
| `reclaim` | 67,000 | payer |
| `cancel` | 64,000 | payer |
| `proposeSplit` | 73,000 | either |
| `acceptSplit` | 121,000 | either |
| `actBySig` (any action, relayed) | 56,000 to 143,000 | relayer |
| `voidPayment` | 48,000 | payer |
| `pushFees` | 62,000 | anyone |
| `pushPayout` | 64,000 | anyone |

A typical deal relayed end to end (open, deliver, release) is about 500,000 gas.

| Deployment | Gas |
|---|---|
| `EscrowFactory` | 3,498,000 |
| `ServiceEscrow` (through the factory) | 2,920,000 |
