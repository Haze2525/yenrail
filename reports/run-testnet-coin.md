# Any coin on Polygon Amoy

Run at 2026-12-15T11:14:40.321Z by scripts/testnet-coin.cjs (18 s). The POL rate is a fixed test rate.

| Step | Result |
|---|---|
| CoinPay | 0xbFe9A2f3DF8e5b366D47F362178A3723bBA77271 (already there) |
| PaySplitter | 0xe49916034ffe87Ad2F38CC651538297A2b91ED78 (already there) |
| invoice A (6 yen) quoted in POL | 0.002 POL at 3000 yen (test rate) |
| paid in POL, not reported | https://amoy.polygonscan.com/tx/0x6063748dda52596115c170114fe33cf1a2990e492b9c10212f5176170a4f78ac |
| found on chain by the server | 0.002 POL, of it to the fee recipient 0.001666666666666667 POL (5 yen), payer 0xD43614c68ec1a27B11bf24302f0afE1D302EE134 |
| reported afterwards as well | paid (no second payment) |
| invoice B (100 yen) paid in JPYC by signature | https://amoy.polygonscan.com/tx/0x243ef2b2f3e281c7d4318f7b7b2a2bbd2f1e5f30b858090efdc016dd031296cc |
| the buyer's POL | unchanged (no gas) |
| the buyer's JPYC | 138.0 -> 38.0 |
| the shop received | 0.000333333333333333 POL and 95.0 JPYC |
| the fee recipient received | 0.001666666666666667 POL and 5.0 JPYC |
| OPERATOR's POL spent (gas, the POL payment, any deployment) | 0.039951860055924739 |
