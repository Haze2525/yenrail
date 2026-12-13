<?php
// yenrail from PHP: one file, no dependency. For a shop on PHP (EC-CUBE, WordPress, Laravel, plain PHP) next to
// a standalone checkout server (npx yenrail serve).
//
//   require 'yenrail.php';
//   $pay = new Yenrail('https://pay.example/pay', getenv('YENRAIL_API_KEY'));
//   $invoice = $pay->createInvoice(['amount' => '1200', 'orderId' => $order->id, 'taxRate' => 10], 'order-' . $order->id);
//   // put $invoice['id'] in the page: Yenrail.checkoutButton('#pay', { endpoint: 'https://pay.example/pay', invoice: id })
//
//   // the webhook: check the signature against the raw body, then read the payment back before handing anything over
//   $raw = file_get_contents('php://input');
//   if (!Yenrail::verifyWebhook($raw, $_SERVER['HTTP_YENRAIL_SIGNATURE'] ?? '', getenv('YENRAIL_HOOK_SECRET'))) { http_response_code(400); exit; }
//   $event = json_decode($raw, true);
//   if ($event['type'] === 'payment.paid' && $pay->payment($event['data']['id'])['status'] === 'paid') { /* mark the order paid, once per $event['id'] */ }

final class YenrailException extends RuntimeException
{
    /** @var string the API's error code (bad_amount, not_found, idempotency_mismatch, …) or "network" */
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

final class Yenrail
{
    /** @var string */
    private $base;
    /** @var string */
    private $key;
    /** @var int */
    private $timeout;

    /**
     * @param string $endpoint where the checkout is mounted, e.g. https://pay.example/pay
     * @param string $apiKey   the checkout's API key (keep it on the server, never in a page)
     */
    public function __construct(string $endpoint, string $apiKey, int $timeoutSeconds = 15)
    {
        $this->base = rtrim($endpoint, '/') . '/v1';
        $this->key = $apiKey;
        $this->timeout = $timeoutSeconds;
    }

    /**
     * Make an invoice. $input: amount (a string, tax included), orderId, memo, expiresInMinutes, taxRate (10, 8, 0),
     * items ([['name' => …, 'amount' => …, 'taxRate' => …]]), metadata, customer.
     * Give $idempotencyKey (your order number is a good one): a retry after a timeout then returns the same invoice.
     */
    public function createInvoice(array $input, ?string $idempotencyKey = null): array
    {
        return $this->call('POST', '/invoices', $input, $idempotencyKey);
    }

    public function cancelInvoice(string $id): array
    {
        return $this->call('POST', '/invoices/' . rawurlencode($id) . '/cancel', new stdClass());
    }

    /** One payment (an invoice keeps its id from open to paid). Read it back before handing over anything costly. */
    public function payment(string $id): array
    {
        return $this->call('GET', '/payments/' . rawurlencode($id));
    }

    /** Payments, newest first. $query: status, orderId, from, to, payer, q, limit, startingAfter. */
    public function payments(array $query = []): array
    {
        return $this->call('GET', '/payments' . ($query ? '?' . http_build_query($query) : ''));
    }

    /**
     * Prepare a refund: amount defaults to all that is left. The answer's "sign" must be signed by the shop's wallet
     * (npx yenrail refund does that on the owner's machine); this server cannot send the shop's money.
     */
    public function createRefund(string $paymentId, ?string $amount = null, string $reason = '', ?string $idempotencyKey = null): array
    {
        $body = ['payment' => $paymentId, 'reason' => $reason];
        if ($amount !== null) {
            $body['amount'] = $amount;
        }
        return $this->call('POST', '/refunds', $body, $idempotencyKey);
    }

    /** The receipt of a paid payment (Japan: the fields of a qualified simplified invoice when the shop has a number). */
    public function receipt(string $paymentId): array
    {
        return $this->call('GET', '/payments/' . rawurlencode($paymentId) . '/receipt');
    }

    /** Events newest first: what the webhook was (or would have been) sent. $query: type, from, to, limit, startingAfter. */
    public function events(array $query = []): array
    {
        return $this->call('GET', '/events' . ($query ? '?' . http_build_query($query) : ''));
    }

    /**
     * True if $rawBody (exactly as received) was signed with $secret within $toleranceSeconds.
     * $secret may be a list while you change it: [new, old].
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
        $headers = ['Authorization: Bearer ' . $this->key, 'Accept: application/json'];
        $ch = curl_init($this->base . $path);
        if ($method === 'POST') {
            $headers[] = 'Content-Type: application/json';
            if ($idempotencyKey !== null && $idempotencyKey !== '') {
                $headers[] = 'Idempotency-Key: ' . $idempotencyKey;
            }
            curl_setopt($ch, CURLOPT_POST, true);
            curl_setopt($ch, CURLOPT_POSTFIELDS, json_encode($body === null ? new stdClass() : $body, JSON_UNESCAPED_UNICODE));
        }
        curl_setopt_array($ch, [
            CURLOPT_HTTPHEADER => $headers,
            CURLOPT_RETURNTRANSFER => true,
            CURLOPT_TIMEOUT => $this->timeout,
            CURLOPT_CONNECTTIMEOUT => 5,
            CURLOPT_FOLLOWLOCATION => false,
        ]);
        $text = curl_exec($ch);
        $status = (int) curl_getinfo($ch, CURLINFO_HTTP_CODE);
        $error = curl_error($ch);
        curl_close($ch);
        if ($text === false) {
            // the answer was lost: with an idempotency key it is safe to send the same request again
            throw new YenrailException('yenrail was not reached: ' . $error, 'network', 0);
        }
        $json = json_decode($text, true);
        if ($status < 200 || $status > 299 || !is_array($json)) {
            $e = is_array($json) && isset($json['error']) ? $json['error'] : [];
            throw new YenrailException($e['message'] ?? ('HTTP ' . $status), $e['code'] ?? 'http_' . $status, $status);
        }
        return $json;
    }
}
