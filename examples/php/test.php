<?php
// Checks examples/php/yenrail.php against a running checkout server (scripts/smoke-php.sh starts one).
//   php test.php <endpoint> <api key> <webhook body file> <signature header> <secret>
require __DIR__ . '/yenrail.php';

[$_, $endpoint, $key, $bodyFile, $header, $secret] = $argv;
$n = 0;
function ok(bool $cond, string $what): void
{
    global $n;
    if (!$cond) {
        fwrite(STDERR, "FAILED: $what\n");
        exit(1);
    }
    $n++;
}

$pay = new Yenrail($endpoint, $key);

// an invoice, and the same one again for a retry with the same key
$a = $pay->createInvoice(['amount' => '1200', 'orderId' => 'php-1', 'taxRate' => 10, 'memo' => '日本語の品名', 'metadata' => ['cart' => 'c-1']], 'php-1');
ok($a['object'] === 'payment' && $a['status'] === 'open' && $a['amount'] === '1200' && $a['memo'] === '日本語の品名', 'createInvoice');
$b = $pay->createInvoice(['amount' => '1200', 'orderId' => 'php-1', 'taxRate' => 10, 'memo' => '日本語の品名', 'metadata' => ['cart' => 'c-1']], 'php-1');
ok($b['id'] === $a['id'], 'a retry with the same Idempotency-Key returns the same invoice');
try {
    $pay->createInvoice(['amount' => '999'], 'php-1');
    ok(false, 'a different body with the same key is refused');
} catch (YenrailException $e) {
    ok($e->errorCode === 'idempotency_mismatch' && $e->status === 409, 'idempotency_mismatch');
}

// reading back, listing, cancelling
ok($pay->payment($a['id'])['metadata']['cart'] === 'c-1', 'payment');
ok($pay->payments(['orderId' => 'php-1'])['total'] === 1, 'payments by orderId');
ok($pay->cancelInvoice($a['id'])['status'] === 'cancelled', 'cancelInvoice');
try {
    $pay->createRefund($a['id']);
    ok(false, 'an unpaid payment cannot be refunded');
} catch (YenrailException $e) {
    ok($e->errorCode === 'not_paid', 'not_paid');
}
try {
    $pay->receipt($a['id']);
    ok(false, 'no receipt before payment');
} catch (YenrailException $e) {
    ok($e->status === 409, 'receipt needs a paid payment');
}
ok(is_array($pay->events()['data']), 'events');
try {
    (new Yenrail($endpoint, 'wrong-key-0123456789'))->payments();
    ok(false, 'a wrong key is refused');
} catch (YenrailException $e) {
    ok($e->status === 401 && $e->errorCode === 'unauthorized', 'unauthorized');
}
try {
    (new Yenrail('http://127.0.0.1:1/pay', $key, 2))->payments();
    ok(false, 'an unreachable server throws');
} catch (YenrailException $e) {
    ok($e->errorCode === 'network' && $e->status === 0, 'network');
}

// a webhook signed by the Node sender (server/shop-api.cjs signWebhook)
$raw = file_get_contents($bodyFile);
ok(Yenrail::verifyWebhook($raw, $header, $secret), 'a signature made by the server verifies');
ok(Yenrail::verifyWebhook($raw, $header, ['another-secret-0123456789', $secret]), 'two secrets while one is changed');
ok(!Yenrail::verifyWebhook($raw, $header, $secret . 'x'), 'a wrong secret');
ok(!Yenrail::verifyWebhook($raw . ' ', $header, $secret), 'a changed body');
ok(!Yenrail::verifyWebhook($raw, preg_replace('/t=\d+/', 't=' . (time() - 3600), $header), $secret), 'an old signature');
ok(!Yenrail::verifyWebhook($raw, '', $secret) && !Yenrail::verifyWebhook($raw, 'v1=zz', $secret), 'a missing or malformed header');

echo "php ok: $n checks\n";
