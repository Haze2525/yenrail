<?php

namespace App\Http\Controllers;

use App\Models\Order;
use Illuminate\Http\Request;
use Illuminate\Support\Facades\Log;

require_once base_path('lib/yenrail.php');

class ShopController extends Controller
{
    private const PRICE = 1200;

    public function index()
    {
        return view('shop.index');
    }

    public function create()
    {
        $order = Order::create(['amount' => self::PRICE]);

        return redirect()->route('order', $order->token);
    }

    public function show(string $token)
    {
        $order = Order::where('token', $token)->firstOrFail();
        try {
            if ($order->settle()) {
                return view('shop.show', ['order' => $order]);
            }
            $invoice = $order->invoice();
        } catch (\YenrailException $e) {
            Log::error('[yenrail] ' . $e->errorCode . ' ' . $e->getMessage());

            return response('The payment cannot start now. Please open this page again in a moment.', 503);
        }
        $endpoint = config('yenrail.endpoint');
        $u = parse_url($endpoint);
        $sdk = ($u['scheme'] ?? 'https') . '://' . ($u['host'] ?? '') . (isset($u['port']) ? ':' . $u['port'] : '') . '/sdk/yenrail.js';

        return view('shop.show', compact('order', 'invoice', 'endpoint', 'sdk'));
    }

    /**
     * WEBHOOK_URL=<this app>/yenrail/webhook on the checkout server. The signature is checked, then the payment is
     * read back from the server; the body itself decides nothing.
     */
    public function webhook(Request $request)
    {
        $raw = $request->getContent();
        $secret = (string) config('yenrail.hook_secret');
        if ($secret === '' || !\Yenrail::verifyWebhook($raw, (string) $request->header('yenrail-signature', ''), $secret)) {
            return response()->json(['ok' => false, 'error' => 'bad_signature'], 400);
        }
        $event = json_decode($raw, true);
        $data = is_array($event['data'] ?? null) ? $event['data'] : [];
        if (($event['type'] ?? '') === 'payment.paid' && preg_match('/^laravel-(\d+)$/', (string) ($data['orderId'] ?? ''), $m)) {
            $order = Order::find((int) $m[1]);
            try {
                $order?->settle();
            } catch (\YenrailException $e) {
                return response()->json(['ok' => false, 'error' => $e->errorCode], 503); // the server sends it again later
            }
        }

        return response()->json(['ok' => true]);
    }
}
