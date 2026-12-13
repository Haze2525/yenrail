# The same scenario as the other check.* files, for examples/market/python.
import os, sys
sys.path.insert(0, "/client")
from yenrail_market import YenrailMarket, YenrailMarketError
E = os.environ
def check(c, what):
    if not c:
        sys.exit("FAILED: " + what)
def code(f):
    try:
        f()
        return "none"
    except YenrailMarketError as e:
        return "%s/%d" % (e.code, e.status)
m = YenrailMarket(E["BASE"], E["KEY"])
check(len(m.session(E["PAYER"])["token"]) > 20, "session")
check(m.user(E["PAYER"])["wallet"], "user wallet")
terms = {"orderId": E["ORDER"], "payerId": E["PAYER"], "payeeId": E["PAYEE"], "amount": "1200"}
d = m.create_deal(terms)
check(d["status"] == "awaiting_offer" and d["amount"] == "1200.0", "create %r" % d)
check(m.create_deal(terms)["id"] == d["id"], "retry gets the same deal")
check(code(lambda: m.create_deal(dict(terms, amount="1300"))) == "order_exists/409", "other terms refused")
check(m.deal_by_order(E["ORDER"])["id"] == d["id"], "by order")
check(code(lambda: m.deal("md_nope")) == "not_found/404", "not found")
check(m.cancel_deal(d["id"])["status"] == "cancelled", "cancel")
check(isinstance(m.events(limit=5), dict), "events")
check(code(lambda: YenrailMarket(E["BASE"], "wrong-key-0123456789").deal(d["id"])).endswith("/401"), "wrong key")
check(YenrailMarket.verify_webhook(E["BODY"], E["HEADER"], E["SECRET"]), "webhook")
check(YenrailMarket.verify_webhook(E["BODY"].encode(), E["HEADER"], ["new-0123456789abcdef", E["SECRET"]]), "webhook, two secrets")
check(not YenrailMarket.verify_webhook(E["BODY"] + " ", E["HEADER"], E["SECRET"]) and not YenrailMarket.verify_webhook(E["BODY"], E["HEADER"], "other-0123456789abcdef"), "forged")
check(not YenrailMarket.verify_webhook(E["BODY"], E["OLD_HEADER"], E["SECRET"]), "stale")
print("python client ok " + sys.version.split()[0])
