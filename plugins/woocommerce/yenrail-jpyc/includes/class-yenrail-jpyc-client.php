<?php
// The checkout server's API, through the WordPress HTTP API. The same calls and webhook check as
// examples/php/yenrail.php, with names prefixed for this plugin.
defined('ABSPATH') || exit;

final class Yenrail_JPYC_Exception extends RuntimeException
{
    /** @var string the API's error code (bad_amount, not_found, …) or "network" */
    public $errorCode;
    /** @var int the HTTP status, 0 when the server was not reached */
    public $status;

    public function __construct(string $message, string $errorCode, int $status)
    {
        parent::__construct($message);
        $this->errorCode = $errorCode;
        $this->status = $status;
    }
}

final class Yenrail_JPYC_Client
{
    /** @var string */
    private $base;
    /** @var string */
    private $key;
    /** @var int */
    private $timeout;

    public function __construct(string $endpoint, string $apiKey, int $timeoutSeconds = 15)
    {
        $this->base = untrailingslashit($endpoint) . '/v1';
        $this->key = $apiKey;
        $this->timeout = $timeoutSeconds;
    }

    /** Make an invoice. The idempotency key makes a retry after a lost answer return the same invoice. */
    public function createInvoice(array $input, ?string $idempotencyKey = null): array
    {
        return $this->call('POST', '/invoices', $input, $idempotencyKey);
    }

    /** One payment (an invoice keeps its id from open to paid). */
    public function payment(string $id): array
    {
        return $this->call('GET', '/payments/' . rawurlencode($id));
    }

    /**
     * True if $rawBody (exactly as received) was signed with $secret within $toleranceSeconds.
     * The header is "t=<unix seconds>,v1=<hex>[,v1=<hex>]": HMAC-SHA256 of "<t>.<body>".
     */
    public static function verifyWebhook(string $rawBody, string $header, $secret, int $toleranceSeconds = 300): bool
    {
        $t = null;
        $signatures = [];
        foreach (explode(',', $header) as $part) {
            $pair = explode('=', trim($part), 2);
            if (count($pair) !== 2) {
                continue;
            }
            if ($pair[0] === 't' && ctype_digit($pair[1])) {
                $t = (int) $pair[1];
            } elseif ($pair[0] === 'v1' && preg_match('/^[0-9a-f]{64}$/', $pair[1]) && count($signatures) < 5) {
                $signatures[] = $pair[1];
            }
        }
        if ($t === null || !$signatures || abs(time() - $t) > $toleranceSeconds) {
            return false;
        }
        $ok = false;
        foreach ((array) $secret as $s) {
            if (!is_string($s) || $s === '') {
                continue;
            }
            $want = hash_hmac('sha256', $t . '.' . $rawBody, $s);
            foreach ($signatures as $got) {
                if (hash_equals($want, $got)) {
                    $ok = true; // every pair is compared: no early exit
                }
            }
        }
        return $ok;
    }

    private function call(string $method, string $path, $body = null, ?string $idempotencyKey = null): array
    {
        $headers = ['Authorization' => 'Bearer ' . $this->key, 'Accept' => 'application/json'];
        $args = [
            'method' => $method,
            'timeout' => $this->timeout,
            'redirection' => 0,
            'headers' => $headers,
        ];
        if ($method === 'POST') {
            $args['headers']['Content-Type'] = 'application/json';
            if ($idempotencyKey !== null && $idempotencyKey !== '') {
                $args['headers']['Idempotency-Key'] = $idempotencyKey;
            }
            $args['body'] = wp_json_encode($body === null ? new stdClass() : $body, JSON_UNESCAPED_UNICODE);
        }
        $res = wp_remote_request($this->base . $path, $args);
        if (is_wp_error($res)) {
            // the answer was lost: with an idempotency key it is safe to send the same request again
            throw new Yenrail_JPYC_Exception(esc_html('yenrail was not reached: ' . $res->get_error_message()), 'network', 0);
        }
        $status = (int) wp_remote_retrieve_response_code($res);
        $json = json_decode((string) wp_remote_retrieve_body($res), true);
        if ($status < 200 || $status > 299 || !is_array($json)) {
            $e = is_array($json) && isset($json['error']) && is_array($json['error']) ? $json['error'] : [];
            throw new Yenrail_JPYC_Exception(esc_html((string) ($e['message'] ?? ('HTTP ' . $status))), esc_html((string) ($e['code'] ?? 'http_' . $status)), absint($status));
        }
        return $json;
    }
}
