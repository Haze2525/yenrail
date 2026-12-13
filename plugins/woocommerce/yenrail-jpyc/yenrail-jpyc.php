<?php
/**
 * Plugin Name: yenrail JPYC
 * Description: JPYC payments through your own Yenrail checkout server. The buyer pays from their wallet straight to the shop's address; this plugin never holds keys or money.
 * Version: 0.1.0
 * Requires at least: 6.4
 * Requires PHP: 7.4
 * Requires Plugins: woocommerce
 * WC requires at least: 8.0
 * WC tested up to: 9.5
 * License: MIT
 * Text Domain: yenrail-jpyc
 *
 * The checkout server (npx yenrail serve) makes the invoice and watches the chain. This plugin:
 *   - adds the payment method (classic and block checkout), for a shop whose currency is JPY (1 JPYC = 1 yen)
 *   - makes an invoice for the order and shows the pay button on the order's pay page
 *   - marks the order paid only when the server says so: a signed webhook, read back over the API, for the order's own
 *     invoice and amount (or the same read when the buyer comes back to the page)
 */

defined('ABSPATH') || exit;

define('YENRAIL_JPYC_FILE', __FILE__);

add_action('before_woocommerce_init', function () {
    if (class_exists(\Automattic\WooCommerce\Utilities\FeaturesUtil::class)) {
        \Automattic\WooCommerce\Utilities\FeaturesUtil::declare_compatibility('custom_order_tables', __FILE__, true);
        \Automattic\WooCommerce\Utilities\FeaturesUtil::declare_compatibility('cart_checkout_blocks', __FILE__, true);
    }
});

add_action('plugins_loaded', function () {
    if (!class_exists('WC_Payment_Gateway')) {
        return;
    }
    require_once __DIR__ . '/includes/yenrail.php';
    require_once __DIR__ . '/includes/class-wc-gateway-yenrail.php';
    add_filter('woocommerce_payment_gateways', function ($gateways) {
        $gateways[] = 'WC_Gateway_Yenrail_JPYC';
        return $gateways;
    });
});

add_action('woocommerce_blocks_loaded', function () {
    if (!class_exists(\Automattic\WooCommerce\Blocks\Payments\Integrations\AbstractPaymentMethodType::class)) {
        return;
    }
    require_once __DIR__ . '/includes/class-yenrail-blocks.php';
    add_action('woocommerce_blocks_payment_method_type_registration', function ($registry) {
        $registry->register(new Yenrail_JPYC_Blocks());
    });
});
