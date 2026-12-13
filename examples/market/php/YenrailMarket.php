<?php
// yenrail marketplace from PHP (Laravel, WordPress, Symfony, plain PHP): one file, no dependency (curl not needed).
// Talks to the marketplace server (npx yenrail market). Keep the API key on the server, never in a page.
//
//   require 'YenrailMarket.php';
//   $market = new YenrailMarket('https://market.example', getenv('YENRAIL_API_KEY'));
//   $token = $market->session((string) $user->id)['token'];   // give it to the user's page (Yenrail.marketPanel)
//   $deal = $market->createDeal(['orderId' => 'A-1', 'payerId' => '42', 'payeeId' => '7', 'amount' => '10000']);
//   YenrailMarket::verifyWebhook(file_get_contents('php://input'), $_SERVER['HTTP_YENRAIL_SIGNATURE'] ?? '', getenv('YENRAIL_HOOK_SECRET'));

final class YenrailMarketException extends RuntimeException
{
    /** @var string the API's error code (no_wallet, consent_required, not_found, …) or "network" */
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

final class YenrailMarket
{
    private $base;
    private $key;
    private $timeout;

    public function __construct(string $base, string $apiKey, int $timeoutSeconds = 15)
    {
        $this->base = rtrim($base, '/');
        $this->key = $apiKey;
        $this->timeout = $timeoutSeconds;
    }

    /** A short-lived sign-in for one of your users' pages. */
    public function session(string $userId, ?int $minutes = null): array
    {
        $body = ['userId' => $userId];
        if ($minutes) {
            $body['minutes'] = $minutes;
        }
        return $this->call('POST', '/v1/sessions', $body);
    }

    public function user(string $userId): array
    {
        return $this->call('GET', '/v1/users/' . rawurlencode($userId));
    }

    /** orderId, payerId, payeeId, amount (a string); optionally fee, deliverDays, reviewDays, revisionDays, rejects, offerDays, metadata. A retry returns the same deal. */
    public function createDeal(array $data): array
    {
        return $this->call('POST', '/v1/deals', $data);
    }

    public function deal(string $id): array
    {
        return $this->call('GET', '/v1/deals/' . rawurlencode($id));
    }

    public function dealByOrder(string $orderId): array
    {
        return $this->call('GET', '/v1/deals?orderId=' . rawurlencode($orderId));
    }

    /** Before the money is in only. */
    public function cancelDeal(string $id): array
    {
        return $this->call('POST', '/v1/deals/' . rawurlencode($id) . '/cancel', []);
    }

    public function events(array $query = []): array
    {
        return $this->call('GET', '/v1/events' . ($query ? '?' . http_build_query($query) : ''));
    }

    /** True if $rawBody (exactly as received) was signed with $secret (or one of [new, old]) within the tolerance. */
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
                    $ok = true;
                }
            }
        }
        return $ok;
    }

    private function call(string $method, string $path, ?array $body = null): array
    {
        $headers = ['Authorization: Bearer ' . $this->key, 'Accept: application/json'];
        $opts = ['method' => $method, 'ignore_errors' => true, 'timeout' => $this->timeout];
        if ($body !== null) {
            $headers[] = 'Content-Type: application/json';
            $opts['content'] = json_encode((object) $body, JSON_UNESCAPED_UNICODE);
        }
        $opts['header'] = implode("\r\n", $headers);
        $text = @file_get_contents($this->base . $path, false, stream_context_create(['http' => $opts]));
        if ($text === false) {
            throw new YenrailMarketException('yenrail was not reached', 'network', 0);
        }
        $status = 0;
        foreach ($http_response_header ?? [] as $h) {
            if (preg_match('#^HTTP/\S+ (\d{3})#', $h, $m)) {
                $status = (int) $m[1];
            }
        }
        $parsed = json_decode($text, true);
        if ($status < 200 || $status > 299 || !is_array($parsed)) {
            $err = is_array($parsed) && isset($parsed['error']) && is_array($parsed['error']) ? $parsed['error'] : [];
            throw new YenrailMarketException($err['message'] ?? ('HTTP ' . $status), $err['code'] ?? ('http_' . $status), $status);
        }
        return $parsed;
    }
}
