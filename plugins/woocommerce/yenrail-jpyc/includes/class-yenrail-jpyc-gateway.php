<?php
// The payment gateway. The order is marked paid only after the checkout server says the order's own invoice was paid
// in full: a webhook is a hint (its signature is checked, then the payment is read back over the API), never proof.
defined('ABSPATH') || exit;

class Yenrail_JPYC_Gateway extends WC_Payment_Gateway
{
    const META_INVOICE = '_yenrail_invoice';
    const META_AMOUNT = '_yenrail_amount';
    const META_TRIES = '_yenrail_tries';
    const META_EVENTS = '_yenrail_events';

    public function __construct()
    {
        $this->id = 'yenrail_jpyc';
        $this->method_title = 'Yenrail JPYC';
        $this->method_description = __('JPYC from the buyer\'s wallet straight to the shop\'s address, through your own Yenrail checkout server (npx yenrail serve). The shop\'s currency must be JPY.', 'yenrail-jpyc');
        $this->has_fields = false;
        $this->supports = ['products'];
        $this->init_form_fields();
        $this->init_settings();
        $this->title = $this->get_option('title');
        $this->description = $this->get_option('description');

        add_action('woocommerce_update_options_payment_gateways_' . $this->id, [$this, 'process_admin_options']);
        add_action('woocommerce_receipt_' . $this->id, [$this, 'receipt_page']);
        add_action('woocommerce_thankyou_' . $this->id, [$this, 'thankyou_page']);
        add_action('woocommerce_api_' . $this->id, [$this, 'webhook']);
    }

    public function init_form_fields()
    {
        $this->form_fields = [
            'enabled' => ['title' => __('Enable', 'yenrail-jpyc'), 'type' => 'checkbox', 'label' => __('Accept JPYC', 'yenrail-jpyc'), 'default' => 'no'],
            'title' => ['title' => __('Title', 'yenrail-jpyc'), 'type' => 'text', 'default' => 'JPYC'],
            'description' => ['title' => __('Description', 'yenrail-jpyc'), 'type' => 'textarea', 'default' => __('Pay with JPYC from your wallet. The pay button appears after you place the order.', 'yenrail-jpyc')],
            'endpoint' => ['title' => __('Checkout server URL', 'yenrail-jpyc'), 'type' => 'text', 'description' => __('Where buyers\' browsers reach the checkout server, e.g. https://pay.example.com/pay. Add this shop\'s origin to the server\'s PAY_ORIGINS.', 'yenrail-jpyc'), 'default' => ''],
            'api_endpoint' => ['title' => __('Server-to-server URL (optional)', 'yenrail-jpyc'), 'type' => 'text', 'description' => __('Only when this shop reaches the checkout server at another address (a private network). Empty: the URL above.', 'yenrail-jpyc'), 'default' => ''],
            'api_key' => ['title' => __('API key', 'yenrail-jpyc'), 'type' => 'password', 'description' => __('The checkout server\'s API_KEY. It can make invoices and read payments; it cannot move money.', 'yenrail-jpyc'), 'default' => ''],
            /* translators: %s: the webhook URL */
            'hook_secret' => ['title' => __('Webhook secret', 'yenrail-jpyc'), 'type' => 'password', 'description' => sprintf(__('The server\'s WEBHOOK_SECRET. Set its WEBHOOK_URL to %s', 'yenrail-jpyc'), esc_html(add_query_arg('wc-api', $this->id, home_url('/')))), 'default' => ''],
            'wallet_url' => ['title' => __('Passkey wallet URL (optional)', 'yenrail-jpyc'), 'type' => 'text', 'description' => __('Lets buyers without a wallet app pay with a passkey.', 'yenrail-jpyc'), 'default' => ''],
        ];
    }

    public function is_available()
    {
        return parent::is_available() && get_woocommerce_currency() === 'JPY' && $this->get_option('endpoint') !== '' && $this->get_option('api_key') !== '';
    }

    private function client(): Yenrail_JPYC_Client
    {
        $base = $this->get_option('api_endpoint') !== '' ? $this->get_option('api_endpoint') : $this->get_option('endpoint');
        return new Yenrail_JPYC_Client($base, $this->get_option('api_key'));
    }

    /** The order total as whole yen ("1200"), or null when it has a fraction (JPYC is paid in whole yen here). */
    private static function yen($total): ?string
    {
        $s = (string) $total;
        if (!preg_match('/^(\d+)(?:\.0+)?$/', $s, $m)) {
            return null;
        }
        return ltrim($m[1], '0') === '' ? '0' : ltrim($m[1], '0');
    }

    /** The order's open invoice: the one it has while it can still be paid, otherwise a new one. */
    private function invoice_for(WC_Order $order): array
    {
        $amount = self::yen($order->get_total());
        if ($amount === null || $amount === '0') {
            throw new Yenrail_JPYC_Exception(esc_html__('The order total must be a whole number of yen.', 'yenrail-jpyc'), 'bad_amount', 0);
        }
        $client = $this->client();
        $id = (string) $order->get_meta(self::META_INVOICE);
        if ($id !== '' && $order->get_meta(self::META_AMOUNT) === $amount) {
            $p = $client->payment($id);
            if (in_array($p['status'] ?? '', ['open', 'paid', 'reserved'], true)) {
                return $p;
            }
        }
        // a new invoice: the key makes a retry after a lost answer return the same one, never a second
        $tries = (int) $order->get_meta(self::META_TRIES) + 1;
        $inv = $client->createInvoice([
            'amount' => $amount,
            'orderId' => 'wc-' . $order->get_id(),
            /* translators: %s: the order number */
            'memo' => sprintf(__('Order #%s', 'yenrail-jpyc'), $order->get_order_number()),
            'expiresInMinutes' => 60,
        ], 'wc-' . $order->get_id() . '-' . $order->get_order_key() . '-' . $amount . '-' . $tries);
        $order->update_meta_data(self::META_INVOICE, $inv['id']);
        $order->update_meta_data(self::META_AMOUNT, $amount);
        $order->update_meta_data(self::META_TRIES, $tries);
        $order->save();
        return $inv;
    }

    public function process_payment($order_id)
    {
        $order = wc_get_order($order_id);
        try {
            $this->invoice_for($order);
        } catch (Yenrail_JPYC_Exception $e) {
            $order->add_order_note('yenrail: ' . $e->getMessage());
            wc_add_notice(__('JPYC payment is not available right now. Please try again, or choose another payment method.', 'yenrail-jpyc'), 'error');
            return ['result' => 'failure'];
        }
        return ['result' => 'success', 'redirect' => $order->get_checkout_payment_url(true)];
    }

    /**
     * Marks the order paid when the server says its own invoice was paid in full. True when the order is paid.
     * Every path that may mark an order paid (the webhook, the buyer's return) goes through here.
     */
    public function settle(WC_Order $order, ?array $payment = null): bool
    {
        if ($order->is_paid()) {
            return true;
        }
        $id = (string) $order->get_meta(self::META_INVOICE);
        if ($id === '' || $order->get_payment_method() !== $this->id) {
            return false;
        }
        $p = $payment && ($payment['id'] ?? '') === $id ? $payment : $this->client()->payment($id);
        if (($p['id'] ?? '') !== $id || ($p['status'] ?? '') !== 'paid' || ($p['amount'] ?? '') !== $order->get_meta(self::META_AMOUNT) || ($p['orderId'] ?? '') !== 'wc-' . $order->get_id()) {
            return false;
        }
        $tx = isset($p['txHash']) ? (string) $p['txHash'] : $id;
        $order->payment_complete($tx);
        /* translators: %1$s: payment id, %2$s: amount, %3$s: payer address, %4$s: transaction hash */
        $order->add_order_note(sprintf(__('JPYC payment %1$s received: %2$s JPYC from %3$s (transaction %4$s).', 'yenrail-jpyc'), $id, $p['amount'], $p['payer'] ?? '?', $tx));
        return true;
    }

    public function receipt_page($order_id)
    {
        $order = wc_get_order($order_id);
        if (!$order || $order->is_paid()) {
            echo '<p>' . esc_html__('This order is paid. Thank you.', 'yenrail-jpyc') . '</p>';
            return;
        }
        try {
            $inv = $this->invoice_for($order);
            if (($inv['status'] ?? '') === 'paid' && $this->settle($order, $inv)) {
                echo '<p>' . esc_html__('This order is paid. Thank you.', 'yenrail-jpyc') . '</p>';
                return;
            }
        } catch (Yenrail_JPYC_Exception $e) {
            $order->add_order_note('yenrail: ' . $e->getMessage());
            echo '<p>' . esc_html__('JPYC payment is not available right now. Please reload this page in a moment.', 'yenrail-jpyc') . '</p>';
            return;
        }
        $config = [
            'endpoint' => untrailingslashit($this->get_option('endpoint')),
            'invoice' => $inv['id'],
            'locale' => strpos(get_locale(), 'ja') === 0 ? 'ja' : 'en',
        ];
        if ($this->get_option('wallet_url') !== '') {
            $config['wallet'] = $this->get_option('wallet_url');
        }
        echo '<div id="yenrail-jpyc" data-invoice="' . esc_attr($inv['id']) . '"></div>';
        wp_enqueue_script('yenrail-sdk', plugins_url('assets/yenrail.js', YENRAIL_JPYC_FILE), [], YENRAIL_JPYC_VERSION, true);
        // after paying, the buyer goes to the order page, which asks the server again before showing it paid
        wp_add_inline_script('yenrail-sdk', '(function(){var c=' . wp_json_encode($config) . ';c.onPaid=function(){window.location.href=' . wp_json_encode($this->get_return_url($order)) . ';};Yenrail.checkoutButton("#yenrail-jpyc",c);})();');
    }


    public function thankyou_page($order_id)
    {
        $order = wc_get_order($order_id);
        if (!$order) {
            return;
        }
        try {
            $paid = $this->settle($order);
        } catch (Yenrail_JPYC_Exception $e) {
            $paid = false;
        }
        if (!$paid) {
            echo '<p>' . esc_html__('We have not seen the payment on chain yet. This page shows it once the checkout server does; the pay button is on the order\'s pay page.', 'yenrail-jpyc') . ' <a href="' . esc_url($order->get_checkout_payment_url(true)) . '">' . esc_html__('Pay for this order', 'yenrail-jpyc') . '</a></p>';
        }
    }

    /** POST /?wc-api=yenrail_jpyc: the checkout server's webhook. */
    public function webhook()
    {
        $raw = file_get_contents('php://input');
        $secret = $this->get_option('hook_secret');
        $header = isset($_SERVER['HTTP_YENRAIL_SIGNATURE']) ? sanitize_text_field(wp_unslash($_SERVER['HTTP_YENRAIL_SIGNATURE'])) : '';
        if ($secret === '' || !Yenrail_JPYC_Client::verifyWebhook((string) $raw, $header, $secret)) {
            status_header(400);
            wp_send_json(['ok' => false, 'error' => 'bad_signature']);
        }
        $event = json_decode((string) $raw, true);
        $data = is_array($event) && isset($event['data']) && is_array($event['data']) ? $event['data'] : [];
        $order = null;
        if (isset($data['orderId']) && preg_match('/^wc-(\d+)$/', (string) $data['orderId'], $m)) {
            $order = wc_get_order((int) $m[1]);
        }
        if ($order && ($data['id'] ?? '') === $order->get_meta(self::META_INVOICE)) {
            try {
                $type = (string) ($event['type'] ?? '');
                if ($type === 'payment.paid') {
                    // never trust the body for the money: read the payment back
                    $this->settle($order);
                } elseif ($type === 'payment.refunded' && $this->first_time($order, (string) ($event['id'] ?? ''))) {
                    /* translators: %1$s: the refunded amount, %2$s: the payment amount */
                    $order->add_order_note(sprintf(__('JPYC refunded on chain: %1$s JPYC of %2$s in total.', 'yenrail-jpyc'), $data['refunded'] ?? '?', $data['amount'] ?? '?'));
                }
            } catch (Yenrail_JPYC_Exception $e) {
                // the server could not be read back: answer an error, so it sends the event again later
                status_header(503);
                wp_send_json(['ok' => false, 'error' => $e->errorCode]);
            }
        }
        wp_send_json(['ok' => true]);
    }

    /** True the first time an event id is seen for this order (events are sent at least once). */
    private function first_time(WC_Order $order, string $eventId): bool
    {
        if ($eventId === '') {
            return false;
        }
        $seen = (array) $order->get_meta(self::META_EVENTS);
        if (in_array($eventId, $seen, true)) {
            return false;
        }
        $seen[] = $eventId;
        $order->update_meta_data(self::META_EVENTS, array_slice($seen, -50));
        $order->save();
        return true;
    }
}
