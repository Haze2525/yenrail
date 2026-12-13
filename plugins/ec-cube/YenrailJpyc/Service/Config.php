<?php

namespace Plugin\YenrailJpyc\Service;

require_once __DIR__ . '/../Resource/lib/yenrail.php';

/**
 * Settings come from the environment (EC-CUBE's .env), so the API key and the webhook secret stay out of the database:
 *   YENRAIL_ENDPOINT      where buyers' browsers reach the checkout server, e.g. https://pay.example.com/pay
 *   YENRAIL_API_ENDPOINT  optional: where this shop reaches it, when that is another address (a private network)
 *   YENRAIL_API_KEY       the checkout server's API_KEY (makes invoices and reads payments; cannot move money)
 *   YENRAIL_HOOK_SECRET   the checkout server's WEBHOOK_SECRET
 *   YENRAIL_WALLET_URL    optional: the passkey wallet, for buyers without a wallet app
 */
class Config
{
    public function get(string $name): string
    {
        $v = $_SERVER[$name] ?? $_ENV[$name] ?? getenv($name);

        return is_string($v) ? trim($v) : '';
    }

    public function ready(): bool
    {
        return $this->get('YENRAIL_ENDPOINT') !== '' && $this->get('YENRAIL_API_KEY') !== '';
    }

    public function client(): \Yenrail
    {
        $base = $this->get('YENRAIL_API_ENDPOINT') !== '' ? $this->get('YENRAIL_API_ENDPOINT') : $this->get('YENRAIL_ENDPOINT');

        return new \Yenrail($base, $this->get('YENRAIL_API_KEY'));
    }

    /** The checkout server serves its SDK at its root: https://pay.example/sdk/yenrail.js for https://pay.example/pay. */
    public function sdkUrl(): string
    {
        $u = parse_url($this->get('YENRAIL_ENDPOINT'));

        return ($u['scheme'] ?? 'https') . '://' . ($u['host'] ?? '') . (isset($u['port']) ? ':' . $u['port'] : '') . '/sdk/yenrail.js';
    }
}
