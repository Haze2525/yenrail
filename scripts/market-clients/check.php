<?php
// The same scenario as the other check.* files, for examples/market/php.
require '/client/YenrailMarket.php';
function check($c, $what) { if (!$c) { fwrite(STDERR, "FAILED: $what\n"); exit(1); } }
function code(callable $f) { try { $f(); return 'none'; } catch (YenrailMarketException $e) { return $e->errorCode . '/' . $e->status; } }
$E = getenv();
$m = new YenrailMarket($E['BASE'], $E['KEY']);
check(strlen($m->session($E['PAYER'])['token']) > 20, 'session');
check($m->user($E['PAYER'])['wallet'], 'user wallet');
$terms = ['orderId' => $E['ORDER'], 'payerId' => $E['PAYER'], 'payeeId' => $E['PAYEE'], 'amount' => '1200'];
$d = $m->createDeal($terms);
check($d['status'] === 'awaiting_offer' && $d['amount'] === '1200.0', 'create ' . json_encode($d));
check($m->createDeal($terms)['id'] === $d['id'], 'retry gets the same deal');
check(code(function () use ($m, $terms) { $m->createDeal(array_merge($terms, ['amount' => '1300'])); }) === 'order_exists/409', 'other terms refused');
check($m->dealByOrder($E['ORDER'])['id'] === $d['id'], 'by order');
check(code(function () use ($m) { $m->deal('md_nope'); }) === 'not_found/404', 'not found');
check($m->cancelDeal($d['id'])['status'] === 'cancelled', 'cancel');
check(is_array($m->events(['limit' => 5])), 'events');
check(str_ends_with(code(function () use ($E, $d) { (new YenrailMarket($E['BASE'], 'wrong-key-0123456789'))->deal($d['id']); }), '/401'), 'wrong key');
check(YenrailMarket::verifyWebhook($E['BODY'], $E['HEADER'], $E['SECRET']), 'webhook');
check(YenrailMarket::verifyWebhook($E['BODY'], $E['HEADER'], ['new-0123456789abcdef', $E['SECRET']]), 'webhook, two secrets');
check(!YenrailMarket::verifyWebhook($E['BODY'] . ' ', $E['HEADER'], $E['SECRET']) && !YenrailMarket::verifyWebhook($E['BODY'], $E['HEADER'], 'other-0123456789abcdef'), 'forged');
check(!YenrailMarket::verifyWebhook($E['BODY'], $E['OLD_HEADER'], $E['SECRET']), 'stale');
echo 'php client ok ' . PHP_VERSION . "\n";
