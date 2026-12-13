# Yenrail in Laravel

A shop in a few files on top of `composer create-project laravel/laravel`: an order, the pay page, and the webhook.
The client is `lib/yenrail.php` (a copy of `examples/php/yenrail.php`: no dependency).

- `app/Models/Order.php`: `invoice()` (one invoice per order, by idempotency key) and `settle()` (paid only when the
  checkout server holds a paid payment for `laravel-<id>` in full; one UPDATE from pending)
- `app/Http/Controllers/ShopController.php`: the order page and the webhook (signature, then read back)
- `routes/web.php`: the webhook route goes without the CSRF middleware
- `config/yenrail.php`: `YENRAIL_ENDPOINT`, `YENRAIL_API_KEY`, `YENRAIL_HOOK_SECRET`, optional `YENRAIL_API_ENDPOINT`

Put the four `YENRAIL_*` values in `.env` (`php artisan serve` does not pass other environment variables on).

Copy the files into a Laravel app (merge `routes/web.php` with yours), then `php artisan migrate`. On the checkout
server set `WEBHOOK_URL=<app>/yenrail/webhook` and the app's origin in `PAY_ORIGINS`. Tested on Laravel 13 by
`node scripts/e2e-frameworks.cjs laravel`.
