=== Yenrail JPYC ===
Contributors: haze2525
Tags: woocommerce, payment gateway, jpyc, stablecoin, polygon
Requires at least: 6.4
Tested up to: 7.2
Requires PHP: 7.4
Stable tag: 0.2.0
License: MIT
License URI: https://opensource.org/licenses/MIT
WC requires at least: 8.0
WC tested up to: 11.3

Accept JPYC (a Japanese yen stablecoin) in WooCommerce. The buyer pays from their wallet straight to the shop's address.

== Description ==

Yenrail JPYC adds a JPYC payment method to WooCommerce. It works with both the classic checkout and the block checkout.

The buyer signs once in their wallet. The shop's own Yenrail checkout server sends the transaction to Polygon and pays the gas, so the buyer needs only JPYC. The payment goes from the buyer's wallet to the shop's wallet in the same transaction. Neither this plugin nor the checkout server holds the shop's money or the shop's wallet key.

* Fee: 5 JPYC per payment on Polygon mainnet, taken from the amount the shop receives. The buyer pays the order total and nothing more.
* No monthly fee. The plugin and the checkout server are open source.
* The order becomes "processing" only after the checkout server reports that the order's own invoice was paid in full. The plugin checks the webhook signature and then reads the payment back over the API.

Yenrail is an independent open source project. It is not affiliated with JPYC Inc. JPYC is a trademark of JPYC Inc.

= Requirements =

* The shop's currency is Japanese yen (1 JPYC = 1 yen), and order totals are whole yen.
* A Yenrail checkout server that you run yourself (`npx yenrail serve`, or the Docker image). See the quick start: https://github.com/Haze2525/yenrail/blob/main/docs/QUICKSTART.ja.md

== External services ==

This plugin connects to the Yenrail checkout server whose URL you enter in the settings. You run this server yourself; it is not operated by the plugin author.

* When an order is placed: the order number, the order total and a short memo ("Order #123") are sent to create an invoice.
* When the order's pay page or thank-you page is shown, and when a webhook arrives: the invoice id is sent to read the payment status.
* The buyer's browser also connects to the same server to load the invoice and send the signed payment.

The checkout server sends the payment to the Polygon network through the RPC node configured on that server. Payments on Polygon are public: the paying address, the receiving address and the amount can be seen by anyone.

* Yenrail source and license: https://github.com/Haze2525/yenrail
* Privacy notes: https://github.com/Haze2525/yenrail/blob/main/docs/PRIVACY.md

== Installation ==

1. Start your Yenrail checkout server with these settings: `PAY_ORIGINS` set to this shop's origin, `WEBHOOK_URL` set to `https://<your shop>/?wc-api=yenrail_jpyc`, and `WEBHOOK_SECRET` set to a long random string.
2. Upload the `yenrail-jpyc` folder to `/wp-content/plugins/` and activate the plugin.
3. Go to WooCommerce > Settings > Payments > Yenrail JPYC. Enter the checkout server URL (as browsers reach it, for example `https://pay.example.com/pay`), the API key and the webhook secret.
4. Place a test order on the Polygon Amoy testnet before you accept real payments.

== Frequently Asked Questions ==

= Does the buyer need POL for gas? =

No. The checkout server pays the gas from its own gas wallet. The buyer needs only JPYC.

= How do I refund? =

Refund from the checkout server's dashboard, or with `npx yenrail refund`. The refund is signed by the shop's wallet. The plugin adds a note to the order when the refund is seen on chain. The 5 JPYC fee is not refunded.

= Can a buyer reverse a payment later? =

No. There is no chargeback. Refunds are sent by the shop.

= Is the code audited? =

No external audit has been done. Report security issues privately as described in https://github.com/Haze2525/yenrail/blob/main/SECURITY.md

== Changelog ==

= 0.2.0 =
* Uses the WordPress HTTP API for calls to the checkout server.
* Ships the payment button script with the plugin instead of loading it from the checkout server.
* Prefixed class names.

= 0.1.0 =
* First release.
