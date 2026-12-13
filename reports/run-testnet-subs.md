# Subscriptions on Polygon Amoy

Run at 2026-12-13T09:10:06.952Z by scripts/testnet-subs.cjs. Periods of 90 seconds. Transactions: https://amoy.polygonscan.com/tx/<hash>

| Step | Result |
|---|---|
| Subscriptions | 0xE7202B97A214D82E5579272956fB80966B8E9CEc (already there) |
| plan A begun, first period paid | 0xdf4e55bd2e446326684a549a192a8f68819565d8de661d11f5e8fa1f39d457ba |
| plan B begun, first period paid | 0xb60f7f7596c8b8926dae1bd4e217a0fbbd036d6997d291d7682c4302937cda70 |
| a second round in the same period | collected nothing |
| plan B cancelled by the buyer's signature | a forged one was refused first |
| plan A second period, completed | 0: 0xdf4e55bd2e446326684a549a192a8f68819565d8de661d11f5e8fa1f39d457ba, 1: 0xab57da10a308bd73d7e496f829db1661815333e025607dd457eaf8e36e543e48 |
| plan B after the cancellation | not collected; the contract refuses with IsCancelled |
| balances | buyer -80, plan A's address +58, plan B's address +19, fee recipient +3 |
| the buyer's gas | none (the balance of the chain's coin did not move) |
| events | subscription.begun, subscription.collected:0, subscription.begun, subscription.collected:0, subscription.cancelled, subscription.collected:1, subscription.completed |
| gas spent by the shop's gas wallet | 0.053395836 POL |
