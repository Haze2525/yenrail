# When a key leaks

What each secret lets someone do, what it cannot do, and what to do the moment you suspect it is out. The contracts
(PaySplitter, ServiceEscrow, Subscriptions) have no owner, admin, upgrade or pause, so there is no master key to
lose: the worst any server-side secret can do is listed here.

| Secret | Someone holding it can | They cannot | Do this |
|---|---|---|---|
| **The shop's recovery phrase** (or the receiving wallet's key) | move everything received so far | change what later buyers sign | 1. Make a new phrase on a clean device. 2. `node scripts/sweep.cjs --phrase phrase.txt --to <new address> --rpc <url> --gas-key gas.txt` at once (it walks every per-order address). 3. Set the new `payeeKey` (old one in `formerPayeeKeys`) or `payee`; hosted: Settings. Unpaid invoices made before name old addresses: make them again. |
| **Gas wallet key** | spend its POL; send authorizations buyers already signed (they still pay only the shop, only the signed amount); cancel subscriptions whose plan names it as canceller | move a buyer's or the shop's tokens; change a payee, amount or fee | 1. New gas wallet, move the POL left, restart with it (collecting keeps working: anyone may collect a due period). 2. Plans made before still name the old canceller: tell those payers a cancellation may come, or have them subscribe again. Prevent: keep little POL in it; pass `canceller` (a separate key) or `canceller: null` to `createSubscriptions`. |
| **API key (full)** | make invoices (always paid to the shop), cancel unpaid invoices, prepare refunds (they stay unsigned), read sales (buyers' addresses, amounts), make payment links, resend webhooks | move money, send a refund (the shop's wallet must sign it), change the payee | Self-hosted: `apiKey: [new, old]`, deploy, then `apiKey: new`. Hosted: make a new key, then revoke the old one (API page). |
| **API key (read)** | read sales | anything else | Same as above with `readKey`. |
| **Webhook secret** | send your server notices that look real: you might hand over goods that were never paid | touch money | Rotate: hosted, "New signing secret" (both secrets sign for 24 hours; `now: true` drops the old one at once); self-hosted, `{ url, secret: new, previousSecret: old }`, and `verifyWebhook(body, header, [new, old])` on your side, then drop old. Always: before handing over anything costly, read the payment back (`GET /v1/payments/:id`, or `checkout.api.verify()`), never act on the notice alone. |
| **xpub** (`payeeKey`) | link all your receiving addresses together (what you sold, to whom, when) | move anything | Make a new phrase and xpub; old xpub in `formerPayeeKeys` keeps past sales in your lists. Sweep if you also want the old addresses empty. |
| **Hosted: a session cookie** | act in the console as that person until it expires | change the wallet, the receiving key or delete the user (each needs a passkey from the last 5 minutes) | You page: "Sign out other devices". |
| **Hosted: a lost device with a passkey** | sign in as that person | | Remove that passkey (You page): its sign-ins end with it. |
| **Hosted: a copy of the store** | read names, accounts, payers' addresses; read webhook secrets | use API keys or sessions (only their hashes are kept); move money | Rotate every webhook secret; tell shops their sales data was exposed. |
| **Self-hosted: a copy of the store** | read invoices (payers' addresses, amounts, your `orderId`/`memo`); with `rcv_secret`, test guesses of customer ids | move money (a signature kept for a pending payment pays only you, only that amount) | Treat as a data leak; replace `rcv_secret` only if customer ids are guessable (the next customer addresses change). |

Keep secrets out of the repository: the scaffold (`npm run init`) writes `.env.example` with names only, and `.env`
is in its `.gitignore`.
