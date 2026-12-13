=== yenrail JPYC ===
Requires at least: 6.4
Tested up to: 7.2
Requires PHP: 7.4
WC requires at least: 8.0
WC tested up to: 11.3
License: MIT

JPYC payments for WooCommerce through your own Yenrail checkout server. The buyer pays from their wallet straight
to the shop's address. The plugin holds no key and no money.

== What you need ==

* The shop's currency is Japanese yen (1 JPYC = 1 yen), and order totals are whole yen.
* A Yenrail checkout server you run (npx yenrail serve, or its Docker image), with:
  PAY_ORIGINS=<this shop's origin>, WEBHOOK_URL=<this shop>/?wc-api=yenrail_jpyc, WEBHOOK_SECRET=<a long random string>.

== Setup ==

1. Copy the yenrail-jpyc folder to wp-content/plugins and activate it.
2. WooCommerce > Settings > Payments > yenrail JPYC: the checkout server URL (as browsers reach it, for example
   https://pay.example.com/pay), the API key, the webhook secret, and optionally the passkey wallet URL.
3. Place a test order on the Amoy testnet before taking real payments.

== How an order is paid ==

1. The buyer chooses JPYC at checkout (classic or block checkout) and places the order. The plugin makes an invoice
   for the order's total on the checkout server.
2. The order's pay page shows the pay button. The buyer pays from a wallet app or the passkey wallet.
3. The order becomes "processing" only when the checkout server says the order's own invoice was paid in full: the
   signed webhook is checked and the payment read back over the API, and the same read happens when the buyer returns.
   A webhook with a wrong signature is refused, and one for an unpaid invoice changes nothing.

Refunds are made from the checkout server's dashboard or with npx yenrail refund, signed by the shop's wallet; the
order gets a note when the refund is seen on chain.

== Tested ==

scripts/e2e-woocommerce.cjs in the yenrail repository runs WordPress and WooCommerce in Docker against a local chain:
block checkout, payment, the webhook alone, and forged webhooks.
