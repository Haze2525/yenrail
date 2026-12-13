# Yenrail in Django

An app (`shop_pay/`) for any Django project: an order, the pay page, and the webhook. The client is
`shop_pay/yenrail.py` (a copy of `examples/python/yenrail.py`: standard library only).

1. Copy `shop_pay/` into the project, add `"shop_pay"` to `INSTALLED_APPS`, and `path("", include("shop_pay.urls"))`
   to the project's urls.
2. Environment: `YENRAIL_ENDPOINT`, `YENRAIL_API_KEY`, `YENRAIL_HOOK_SECRET`, optional `YENRAIL_API_ENDPOINT`.
3. `python manage.py makemigrations shop_pay && python manage.py migrate`.
4. On the checkout server set `WEBHOOK_URL=<app>/yenrail/webhook` and the app's origin in `PAY_ORIGINS`.

`Order.settle()` marks an order paid only when the checkout server holds a paid payment for `django-<id>` in full,
with one UPDATE from pending. The webhook view checks the signature, then reads the payment back.
Tested on Django 5 by `node scripts/e2e-frameworks.cjs django`.
