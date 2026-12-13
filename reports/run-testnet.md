# Testnet run (Polygon Amoy, chain 80002, testnet JPYC)

Contract `0x247C5c677678088f5D50F1D9f3EB38322A246a84`, token `0xE7C3D8C9a439feDe00D2600032D5dB0Be71C3c29`, 2026-12-13T09:06:26.760Z

- passed: payment (one signature, no approval), delivery, rejection, redelivery, release (14.3 s): deal 1
- passed: payee declines (refund in full) (5.0 s)
- passed: settlement (split proposed and accepted) (7.4 s)
- passed: the relayer refuses a payment with altered terms (0.2 s): terms_mismatch
- passed: fees pushed to the platform (8.5 s): received 8.0
- passed: trace and books (0.5 s): deal 1: 10 events; contract balance 0 = open 0 + fees 0 + deferred 0

parties' POL: payer unchanged, payee unchanged
gas spent by the relayer 0.1638468 POL (36 s in total)

**Result: 6 / 6**
