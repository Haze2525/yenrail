# YenrailJpyc (EC-CUBE 4.3)

JPYC payments for EC-CUBE 4.3 through your own Yenrail checkout server (`npx yenrail serve`). The buyer's
wallet pays the shop's address directly; neither this plugin nor the checkout server holds money or keys that can
move it.

## Install

1. Copy this folder to `app/Plugin/YenrailJpyc`.
2. Add to EC-CUBE's `.env`:

   ```
   YENRAIL_ENDPOINT=https://pay.example.com/pay       # where buyers' browsers reach the checkout server
   YENRAIL_API_KEY=...                                # the server's API_KEY
   YENRAIL_HOOK_SECRET=...                            # the server's WEBHOOK_SECRET
   # YENRAIL_API_ENDPOINT=http://10.0.0.5:8787/pay    # optional: a private address for server-to-server calls
   # YENRAIL_WALLET_URL=https://wallet.example.com/   # optional: the passkey wallet, for buyers without a wallet app
   ```

3. `bin/console eccube:plugin:install --code=YenrailJpyc` and `bin/console eccube:plugin:enable --code=YenrailJpyc`
   (or install and enable it from 管理画面 > オーナーズストア > プラグイン).
4. On the checkout server set `WEBHOOK_URL=https://<shop>/yenrail_jpyc/webhook` and add the shop's origin to
   `PAY_ORIGINS`. 管理画面 shows what is set at `/admin/yenrail_jpyc/config` (never the key or the secret).

Enabling adds the payment method 「JPYC」 to every delivery method, and the pay pages with the shop's layout. Disabling
hides the method; it is never deleted, because past orders point at it.

## How an order is paid

- 「注文する」 holds the order as 決済処理中 and opens the pay page with the checkout server's button (an invoice for
  the order's total in whole yen, valid 60 minutes; opening the page again reuses it).
- The order becomes 新規受付, with a payment date, a note (payment id, payer, transaction) and the order mail, only
  when the checkout server holds a paid payment for `eccube-<order id>` for the full amount. Whichever comes first,
  the signed webhook or the buyer's return, settles it; the move is one UPDATE from 決済処理中, so it happens once.
- The webhook's body decides nothing: the signature is checked, then the payment is read back from the server.

Refunds are made on the checkout server's dashboard (signed by the shop's wallet).

Tested on EC-CUBE 4.3.1-p1 (PHP 8.3, SQLite) by `node scripts/e2e-eccube.cjs`.
