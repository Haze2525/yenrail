# Yenrail in Rails

A shop in a few files on top of `rails new`: an order, the pay page, and the webhook. The client is
`lib/yenrail.rb` (a copy of `examples/ruby/yenrail.rb`: standard library only).

- `app/models/order.rb`: `invoice!` (one invoice per order, by idempotency key) and `settle!` (paid only when the
  checkout server holds a paid payment for `rails-<id>` in full; one UPDATE from pending)
- `app/controllers/shop_controller.rb`: the order page (settles on view, else shows the pay button) and the webhook
  (signature, then read back)
- `config/initializers/yenrail.rb`: `YENRAIL_ENDPOINT`, `YENRAIL_API_KEY`, `YENRAIL_HOOK_SECRET`,
  optional `YENRAIL_API_ENDPOINT`

Copy `app/`, `config/routes.rb`, `config/initializers/yenrail.rb`, `db/migrate/` and `lib/` into a Rails app, then
`bin/rails db:migrate`. On the checkout server set `WEBHOOK_URL=<app>/yenrail/webhook` and the app's origin in
`PAY_ORIGINS`. Tested on Rails 8 by `node scripts/e2e-rails.cjs`.
