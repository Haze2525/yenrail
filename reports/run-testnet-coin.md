# Any coin on Polygon Amoy

Run at 2026-12-15T10:51:53.906Z by scripts/testnet-coin.cjs (19 s). The POL rate is a fixed test rate.

| Step | Result |
|---|---|
| CoinPay | 0xbFe9A2f3DF8e5b366D47F362178A3723bBA77271 (deployed in 0x4db2c190307115926b1947be042f5bd0465bf20f19bce0e62d01e1499ab03101) |
| PaySplitter | 0xe49916034ffe87Ad2F38CC651538297A2b91ED78 (already there) |
| invoice A (6 yen) quoted in POL | 0.002 POL at 3000 yen (test rate) |
| paid in POL, not reported | https://amoy.polygonscan.com/tx/0x1585c7b0501ba3c0b55c3591b49046e771b9d658cb22d3eecb1542c8dd0d35e0 |
| found on chain by the server | 0.002 POL, of it to the fee recipient 0.000333333333333334 POL (1 yen), payer 0xD43614c68ec1a27B11bf24302f0afE1D302EE134 |
| reported afterwards as well | paid (no second payment) |
| invoice B (100 yen) paid in JPYC by signature | https://amoy.polygonscan.com/tx/0xcd9f3272490973cb43f5f6dfb02eac5f5ded08805a5684c3212db2f07ed27b87 |
| the buyer's POL | unchanged (no gas) |
| the buyer's JPYC | 238.0 -> 138.0 |
| the shop received | 0.001666666666666666 POL and 99.0 JPYC |
| the fee recipient received | 0.000333333333333334 POL and 1.0 JPYC |
| OPERATOR's POL spent (gas, the POL payment, any deployment) | 0.120150150255237411 |
