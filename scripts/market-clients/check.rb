# The same scenario as the other check.* files, for examples/market/ruby.
require "/client/yenrail_market"
def check(c, what) = (abort("FAILED: #{what}") unless c)
def code
  yield
  "none"
rescue YenrailMarketError => e
  "#{e.code}/#{e.status}"
end
e = ENV
m = YenrailMarket.new(e["BASE"], e["KEY"])
check(m.session(e["PAYER"])["token"].size > 20, "session")
check(m.user(e["PAYER"])["wallet"], "user wallet")
terms = { orderId: e["ORDER"], payerId: e["PAYER"], payeeId: e["PAYEE"], amount: "1200" }
d = m.create_deal(terms)
check(d["status"] == "awaiting_offer" && d["amount"] == "1200.0", "create #{d}")
check(m.create_deal(terms)["id"] == d["id"], "retry gets the same deal")
check(code { m.create_deal(terms.merge(amount: "1300")) } == "order_exists/409", "other terms refused")
check(m.deal_by_order(e["ORDER"])["id"] == d["id"], "by order")
check(code { m.deal("md_nope") } == "not_found/404", "not found")
check(m.cancel_deal(d["id"])["status"] == "cancelled", "cancel")
check(m.events(limit: 5).is_a?(Hash), "events")
check(code { YenrailMarket.new(e["BASE"], "wrong-key-0123456789").deal(d["id"]) }.end_with?("/401"), "wrong key")
check(YenrailMarket.verify_webhook(e["BODY"], e["HEADER"], e["SECRET"]), "webhook")
check(YenrailMarket.verify_webhook(e["BODY"], e["HEADER"], ["new-0123456789abcdef", e["SECRET"]]), "webhook, two secrets")
check(!YenrailMarket.verify_webhook(e["BODY"] + " ", e["HEADER"], e["SECRET"]) && !YenrailMarket.verify_webhook(e["BODY"], e["HEADER"], "other-0123456789abcdef"), "forged")
check(!YenrailMarket.verify_webhook(e["BODY"], e["OLD_HEADER"], e["SECRET"]), "stale")
puts "ruby client ok #{RUBY_VERSION}"
