# The live JPYC contract, read on 2026-12-12 (Polygon block 98,914,359)

Read-only calls to `0xE7C3D8C9a439feDe00D2600032D5dB0Be71C3c29`; nothing was sent.

- Proxy; implementation `0xafac17fc3936a29ca2d2787ced3c5d1c52007d2e` (20,019 bytes).
- `name()` "JPY Coin", `symbol()` "JPYC", `decimals()` 18. `version()`, `DOMAIN_SEPARATOR()` and `eip712Domain()` are not exposed;
  the domain the SDK uses (name "JPY Coin", version "1", chain 137) is the one the contract accepts: signatures made with it
  pass on the fork (test/fork-jpyc.cjs, reports/run-fork.md).
- The implementation has `permit` (EIP-2612), `transferWithAuthorization`, `receiveWithAuthorization`, `cancelAuthorization`
  (EIP-3009), `transferFrom`, `approve`, `increaseAllowance`, `blocklist`, `pause`. `nonces(address)` and `authorizationState` answer.

On a local fork at block 98,914,362 with this contract's code and state:

- test/fork-jpyc.cjs, 4 / 4: one-time payment through PaySplitter to an address per order; a subscription begun with the real
  permit and mandate, collected monthly, a month missed without balance, cancelled by signature; a fee recipient frozen by the
  issuer (the shop receives the full amount) and a frozen shop address (the month is missed, nothing charged later); a sweep
  by signed transfer.
- scripts/run-all.cjs, 21 / 21 escrow scenarios, books balance (reports/run-fork.md).

Not covered: a real network (block times, gas prices, node failures). That needs a testnet run with test POL.
