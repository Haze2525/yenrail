# The shop checkout on Polygon Amoy

Run at 2026-12-13T08:55:11.473Z by scripts/testnet-shop.cjs. Transactions: https://amoy.polygonscan.com/tx/<hash>

| Step | Result |
|---|---|
| PaySplitter | 0xe49916034ffe87Ad2F38CC651538297A2b91ED78 (deployed in 0x54e38c7c3bc93ba46a3429cd1d82919dc62d61d35310fc0c4360c4e3b973a7e5) |
| Subscriptions | 0xE7202B97A214D82E5579272956fB80966B8E9CEc (deployed in 0xb9f6132bf0790f7e9b2361802c68bfe9dc54c2eed44dab4dac533c6afcd2bdf8) |
| invoice | inv_b1b6f6441176a0bc437215e4b69b82ce |
| paid to (the order's own address) | 0xe65996228a974028aa792c829e69E4D87bFE99F9 |
| payment | 0xffcdb5ae8c72e1109fcc155615da340843ceff6d4889e29c68409ce0452473fb |
| balances | buyer -1200, the order's address +1199, fee recipient +1 |
| receipt | qualified_simplified_invoice, 2026-12-13, tax 10%: 109 |
| store against the chain | checked 1, no problems |
| refund of 500 | 0x9ed2f08f84f8686d493397705c051928fd3a625460600d8542670027336881a2 |
| events | payment.paid, payment.refunded |
| health | ok true, block 55329286, gas wallet 0.79869058 |
