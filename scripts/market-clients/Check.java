// The same scenario as the other check.* files, for examples/market/java.
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.function.Supplier;

public class Check {
    static void check(boolean c, String what) {
        if (!c) { System.err.println("FAILED: " + what); System.exit(1); }
    }
    static String code(Supplier<Object> f) {
        try { f.get(); return "none"; } catch (YenrailMarket.Error e) { return e.code + "/" + e.status; }
    }
    public static void main(String[] a) {
        Map<String, String> E = System.getenv();
        YenrailMarket m = new YenrailMarket(E.get("BASE"), E.get("KEY"));
        check(((String) m.session(E.get("PAYER"), null).get("token")).length() > 20, "session");
        check(m.user(E.get("PAYER")).get("wallet") != null, "user wallet");
        Map<String, Object> terms = new LinkedHashMap<>(Map.of("orderId", E.get("ORDER"), "payerId", E.get("PAYER"), "payeeId", E.get("PAYEE"), "amount", "1200"));
        Map<String, Object> d = m.createDeal(terms);
        check("awaiting_offer".equals(d.get("status")) && "1200.0".equals(d.get("amount")), "create " + d);
        check(d.get("id").equals(m.createDeal(terms).get("id")), "retry gets the same deal");
        Map<String, Object> other = new LinkedHashMap<>(terms);
        other.put("amount", "1300");
        check(code(() -> m.createDeal(other)).equals("order_exists/409"), "other terms refused");
        check(d.get("id").equals(m.dealByOrder(E.get("ORDER")).get("id")), "by order");
        check(code(() -> m.deal("md_nope")).equals("not_found/404"), "not found");
        check("cancelled".equals(m.cancelDeal((String) d.get("id")).get("status")), "cancel");
        check(m.events(5) != null, "events");
        check(code(() -> new YenrailMarket(E.get("BASE"), "wrong-key-0123456789").deal((String) d.get("id"))).endsWith("/401"), "wrong key");
        check(YenrailMarket.verifyWebhook(E.get("BODY"), E.get("HEADER"), List.of(E.get("SECRET")), 300), "webhook");
        check(YenrailMarket.verifyWebhook(E.get("BODY"), E.get("HEADER"), List.of("new-0123456789abcdef", E.get("SECRET")), 300), "webhook, two secrets");
        check(!YenrailMarket.verifyWebhook(E.get("BODY") + " ", E.get("HEADER"), List.of(E.get("SECRET")), 300) && !YenrailMarket.verifyWebhook(E.get("BODY"), E.get("HEADER"), List.of("other-0123456789abcdef"), 300), "forged");
        check(!YenrailMarket.verifyWebhook(E.get("BODY"), E.get("OLD_HEADER"), List.of(E.get("SECRET")), 300), "stale");
        System.out.println("java client ok " + System.getProperty("java.version"));
    }
}
