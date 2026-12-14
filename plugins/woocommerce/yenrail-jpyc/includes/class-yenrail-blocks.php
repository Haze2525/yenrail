<?php
// The payment method in the block checkout (the default checkout since WooCommerce 8.3). The pay button itself comes
// after the order is placed, on the order's pay page, as in the classic checkout.
defined('ABSPATH') || exit;

use Automattic\WooCommerce\Blocks\Payments\Integrations\AbstractPaymentMethodType;

final class Yenrail_JPYC_Blocks extends AbstractPaymentMethodType
{
    protected $name = 'yenrail_jpyc';

    public function initialize()
    {
        $this->settings = get_option('woocommerce_yenrail_jpyc_settings', []);
    }

    public function is_active()
    {
        $gateways = WC()->payment_gateways() ? WC()->payment_gateways()->payment_gateways() : [];
        return isset($gateways['yenrail_jpyc']) && $gateways['yenrail_jpyc']->is_available();
    }

    public function get_payment_method_script_handles()
    {
        wp_register_script('yenrail-jpyc-blocks', plugins_url('assets/blocks.js', YENRAIL_JPYC_FILE), ['wc-blocks-registry', 'wp-element', 'wp-html-entities'], YENRAIL_JPYC_VERSION, true);
        return ['yenrail-jpyc-blocks'];
    }

    public function get_payment_method_data()
    {
        return [
            'title' => $this->get_setting('title'),
            'description' => $this->get_setting('description'),
        ];
    }
}
