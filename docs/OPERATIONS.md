# Running it in production

What an operator runs, watches, and does when something goes wrong. Read [INTEGRATION.md](INTEGRATION.md) first for how the pieces fit, and [DEPLOYMENT.md](DEPLOYMENT.md) for putting contracts on a chain.

## The shop checkout as a server of its own

For the shop checkout (payments straight to the shop's wallet), `npx yenrail serve` is the whole deployment: one
process set up from environment variables (`.env.example`), or the container in `Dockerfile`.

| Part | Choose |
|---|---|
| Store (`STORE`) | `sqlite:<file>` (default): one server, every write on disk before the call returns. `postgres://…`: your own database, and more than one server. `file:<file>`: a JSON file, for trying it out |
| More than one server | With PostgreSQL every server asks for the same advisory lock; one gets it, serves and writes, and the others stand by (`/healthz` 200, `/readyz` 503) and take over when it stops. `docker-compose.yml` runs two. The servers keep small counters in memory (the next receiving address, the gas wallet's nonce), which is why only one writes at a time |
| Nodes (`RPC_URL`) | two or more, separated by commas: a node that is down does not stop the shop |
| TLS | a proxy or load balancer in front; the server listens on 127.0.0.1 unless `HOST` says otherwise. Set `TRUST_PROXY` to the number of proxies in front (`1` for one) so the rate limit counts the client, not the proxy; the client is read from the right of X-Forwarded-For |
| Secrets | `GAS_WALLET_KEY_FILE`, `API_KEY_FILE`, `READ_KEY_FILE`, `WEBHOOK_SECRET_FILE`: files mounted by your secret manager, instead of values in the environment |
| Probes | `/healthz` (liveness), `/readyz` (readiness: the node answers, and this server is the one that serves) |
| Monitoring | scrape `GET /pay/v1/metrics` with the read key; alert on `yenrail_up == 0`, `yenrail_gas_low == 1`, `yenrail_webhooks_pending` staying above 0, `yenrail_verify_problems > 0`, `yenrail_chain_lag_seconds` |
| Notices | `shop.problem` and `shop.gas_low` arrive on the webhook like payments do; `GET /pay/v1/events` reads them back |
| Logs | one JSON line per request on stdout: method, path, status, milliseconds. No client address, no query string |
| Stopping | SIGTERM: stop accepting, finish the payment being sent and write its notices, then close the store |
| Backups | SQLite: `kv.backup(file)` copies the database while it runs (or copy the file while stopped). PostgreSQL: your own procedure for the one table `yenrail_kv`. Losing the store loses order numbers and descriptions, not sales: paid payments are read back from the chain |

`bash scripts/smoke-docker.sh` builds the image and checks all of this on a local chain: a non-root user, a read-only
file system, the probes, an invoice, and the data still there after a restart.

Refunds are signed off the server, by the wallet that holds the shop's money: `npx yenrail refund --api … --key-file … --payment <id> --phrase phrase.txt`
on the owner's machine (docs/API.md, Refunds).

## What you run

| Process | Holds | If it stops |
|---|---|---|
| Relay endpoint (`createRelay`) | one key with gas money only | users cannot act through you; they can still act from their own wallets |
| Watcher loop (`createWatcher`) | a state file it can rebuild from the chain | no reminders, no automatic settlement after review, no alerts; no funds are affected |
| RPC access | nothing | both of the above stop; use more than one provider |

Nothing you run can move users' funds. The worst an outage does is delay.

## The relayer key

- Keep it separate from any treasury or fee-receiving address. It needs gas money and nothing else.
- `createRelay` takes any ethers `Signer`. In production use one backed by a key service (AWS KMS, Google Cloud KMS, an HSM, or a custody provider's signer) instead of a raw private key in an environment variable. The relayer only ever calls `getAddress()` and `sendTransaction()`.
- Keep the balance between a floor and a ceiling: the floor (`limits.minRelayerBalance`) stops relaying before the key runs dry; the ceiling limits what a leaked key costs you.
- Rotating the key: start a second relay process with the new key, point the endpoint at it, let the old one finish its pending transactions, then empty it. Nothing on chain refers to the relayer's address.

## RPC providers

Use at least two providers. ethers' `FallbackProvider` works as the signer's provider and as the watcher's `provider`. For the SDK on the server, pass `provider` (any EIP-1193 provider) or `rpcUrl`.

Set the watcher's `confirmations` to what the chain needs for finality in practice (the integration guide uses 20 for Polygon). Events younger than that are not acted on.

## The loop

```js
setInterval(async () => {
  await watcher.poll();                 // mirror new events
  await watcher.tick();                 // reminders; settle deals whose review period is over
  await relay.speedUp();                // resend relayed transactions stuck for 3 minutes with higher fees
  for (const a of await watcher.check()) page(a);
}, 60_000);
```

Run exactly one relay process per key. The relayer tracks its nonce in memory; two processes with one key will collide.

## Alerts and what to do

| Code | Meaning | Do |
|---|---|---|
| `books_mismatch` | the contract balance differs from what the events say it should hold | stop relaying new payments (take the endpoint down, or set `limits.globalOpenMax` to 0 if `openTotal` is wired) and investigate. A positive difference is usually tokens sent to the contract by mistake; a negative one is serious |
| `state_drift` | the watcher's own state differs from the chain | `watcher.rebuild()` |
| `relayer_low` | gas balance under the floor | top up the relayer address |
| `relayer_stuck` | a relayed transaction has not been mined for 5 minutes | `relay.speedUp()` (the loop above already calls it); if it persists, check the RPC provider and the network's fee level |
| `lagging` | the watcher is behind the chain head | check RPC access; reminders and settlement are late until it catches up |
| `token_paused` | the token issuer paused all transfers | nothing moves; wait, then `pushPayout` deferred payouts |
| `payout_deferred` | a payout was refused by the token and recorded | `pushPayout(recipient)` once the recipient is unfrozen or the token unpaused; anyone may call it |
| `notice_failed` | a reminder could not be delivered | fix the contact; the watcher will not settle that deal automatically until both reminders reached the payer |

## If a flaw is found in the contract

The contract cannot be paused or upgraded. That is the point of it, and it means:

1. Stop opening new deals on the affected deployment: refuse `openWithSignatures` and `openWithAllowance` in the relay endpoint (or set `limits.globalOpenMax` to 0 if `openTotal` is wired).
2. Tell users with open deals what to do. Depending on the flaw, the safest way out is usually for the parties to close their deals (release, refund, or an agreed split) through you while the relayer still carries their actions.
3. Deploy the fixed version next to the old one. Its address differs because the bytecode differs. Point new orders at it.
4. Keep the watcher running on the old deployment until every deal there is closed and every fee and deferred payout has been pushed.

Your exposure at any moment is what is open in the contract, so keep `globalOpenMax` at an amount you could make good.

## Bookkeeping

```js
const rows = await pay.journal({ fromBlock, toBlock });          // every movement of money
fs.writeFileSync('escrow-2026-12.csv', Yenrail.toCsv(rows));    // for the accountant
const mine = await pay.journal(range, { account: feeRecipient }); // your own fee income only
```

| Row | Debit / credit for the operator | Note |
|---|---|---|
| `deposit` | none (the payer's money in the contract) | not the operator's asset or liability |
| `payout`, `refund` | none | `settled: false` means the token refused it; a later `payout_pushed` row completes it |
| `fee_accrued` | fee income, receivable | earned when the deal closes; still inside the contract |
| `fee_paid` | receivable becomes cash | tokens arrive at the fee recipient |

Ask your accountant how the token itself is classified where you are, and how to treat the gas the relayer spends (often a disposal of a crypto-asset). Each row has the transaction hash and block time, which is the audit trail.

Run `reconcile()` (or let `watcher.check()` do it) before closing the books for a period: it must return `ok: true`.

## Backups

- Your order database and the relay ledger file (`ledgerPath`) are yours to back up. The ledger records every relayed and refused call and is your evidence of what you carried.
- The watcher state needs no backup: `watcher.rebuild()` reads it again from the chain.
- The chain is the record of money. Keep the deployment record (contract address, token, cap, `fromBlock`, commit) somewhere you will find it in ten years.

## Upgrading the SDK and servers

The SDK and the reference servers follow [VERSIONING.md](VERSIONING.md). They can be upgraded at any time; deployed contracts do not change. A new SDK version keeps working with every contract deployed from the same `ServiceEscrow` version (EIP-712 version `1`).
