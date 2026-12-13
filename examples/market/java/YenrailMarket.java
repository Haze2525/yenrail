// yenrail marketplace from Java 11+ (Spring Boot, Jakarta EE, plain Java): one file, no dependency.
// Talks to the marketplace server (npx yenrail market). Keep the API key on the server, never in a page.
// Answers are plain Maps and Lists (a small JSON reader is included so the file needs no library).
//
//   YenrailMarket market = new YenrailMarket("https://market.example", System.getenv("YENRAIL_API_KEY"));
//   String token = (String) market.session("42", null).get("token");          // to the user's page (Yenrail.marketPanel)
//   Map<String, Object> deal = market.createDeal(Map.of("orderId", "A-1", "payerId", "42", "payeeId", "7", "amount", "10000"));
//   YenrailMarket.verifyWebhook(rawBody, request.getHeader("Yenrail-Signature"), List.of(hookSecret), 300);
import java.net.URI;
import java.net.URLEncoder;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.time.Duration;
import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import javax.crypto.Mac;
import javax.crypto.spec.SecretKeySpec;

public final class YenrailMarket {
    /** The server's answer to a refused call, or code "network" when it was not reached. */
    public static final class Error extends RuntimeException {
        public final String code;
        public final int status;

        public Error(String message, String code, int status) {
            super(message);
            this.code = code;
            this.status = status;
        }
    }

    private final String base;
    private final String key;
    private final HttpClient http = HttpClient.newBuilder().connectTimeout(Duration.ofSeconds(15)).build();

    public YenrailMarket(String base, String apiKey) {
        this.base = base.replaceAll("/+$", "");
        this.key = apiKey;
    }

    /** A short-lived sign-in for one of your users' pages (minutes null: the server's default, 30). */
    public Map<String, Object> session(String userId, Integer minutes) {
        Map<String, Object> b = new LinkedHashMap<>();
        b.put("userId", userId);
        if (minutes != null) b.put("minutes", minutes);
        return call("POST", "/v1/sessions", b);
    }

    public Map<String, Object> user(String userId) {
        return call("GET", "/v1/users/" + enc(userId), null);
    }

    /** orderId, payerId, payeeId, amount (a string); optionally fee, deliverDays, reviewDays, revisionDays, rejects, offerDays, metadata. A retry returns the same deal. */
    public Map<String, Object> createDeal(Map<String, Object> data) {
        return call("POST", "/v1/deals", data);
    }

    public Map<String, Object> deal(String id) {
        return call("GET", "/v1/deals/" + enc(id), null);
    }

    public Map<String, Object> dealByOrder(String orderId) {
        return call("GET", "/v1/deals?orderId=" + enc(orderId), null);
    }

    /** Before the money is in only. */
    public Map<String, Object> cancelDeal(String id) {
        return call("POST", "/v1/deals/" + enc(id) + "/cancel", new LinkedHashMap<>());
    }

    public Map<String, Object> events(int limit) {
        return call("GET", "/v1/events?limit=" + limit, null);
    }

    /** True if rawBody (exactly as received) was signed with one of secrets within toleranceSeconds. */
    public static boolean verifyWebhook(String rawBody, String header, List<String> secrets, long toleranceSeconds) {
        long t = -1;
        List<byte[]> sigs = new ArrayList<>();
        for (String part : (header == null ? "" : header).split(",")) {
            int i = part.indexOf('=');
            if (i <= 0) continue;
            String k = part.substring(0, i).trim(), v = part.substring(i + 1).trim();
            if (k.equals("t") && v.matches("\\d{1,18}")) t = Long.parseLong(v);
            else if (k.equals("v1") && v.matches("[0-9a-f]{64}") && sigs.size() < 5) sigs.add(hex(v));
        }
        if (t < 0 || sigs.isEmpty() || Math.abs(System.currentTimeMillis() / 1000 - t) > toleranceSeconds) return false;
        boolean ok = false;
        for (String s : secrets) {
            if (s == null || s.isEmpty()) continue;
            try {
                Mac mac = Mac.getInstance("HmacSHA256");
                mac.init(new SecretKeySpec(s.getBytes(StandardCharsets.UTF_8), "HmacSHA256"));
                byte[] want = mac.doFinal((t + "." + rawBody).getBytes(StandardCharsets.UTF_8));
                for (byte[] g : sigs) if (MessageDigest.isEqual(want, g)) ok = true;
            } catch (Exception e) {
                return false;
            }
        }
        return ok;
    }

    @SuppressWarnings("unchecked")
    private Map<String, Object> call(String method, String path, Map<String, Object> body) {
        HttpRequest.Builder rb = HttpRequest.newBuilder(URI.create(base + path)).timeout(Duration.ofSeconds(15))
                .header("Authorization", "Bearer " + key).header("Accept", "application/json");
        if (body != null) rb.header("Content-Type", "application/json").method(method, HttpRequest.BodyPublishers.ofString(Json.write(body)));
        else rb.method(method, HttpRequest.BodyPublishers.noBody());
        HttpResponse<String> res;
        try {
            res = http.send(rb.build(), HttpResponse.BodyHandlers.ofString(StandardCharsets.UTF_8));
        } catch (Exception e) {
            throw new Error("yenrail was not reached: " + e.getMessage(), "network", 0);
        }
        Object parsed;
        try {
            parsed = Json.read(res.body());
        } catch (RuntimeException e) {
            parsed = null;
        }
        int status = res.statusCode();
        if (status < 200 || status > 299 || !(parsed instanceof Map)) {
            String message = "HTTP " + status, code = "http_" + status;
            if (parsed instanceof Map && ((Map<String, Object>) parsed).get("error") instanceof Map) {
                Map<String, Object> e = (Map<String, Object>) ((Map<String, Object>) parsed).get("error");
                if (e.get("message") instanceof String) message = (String) e.get("message");
                if (e.get("code") instanceof String) code = (String) e.get("code");
            }
            throw new Error(message, code, status);
        }
        return (Map<String, Object>) parsed;
    }

    private static String enc(String s) {
        return URLEncoder.encode(s, StandardCharsets.UTF_8).replace("+", "%20");
    }

    private static byte[] hex(String s) {
        byte[] b = new byte[s.length() / 2];
        for (int i = 0; i < b.length; i++) b[i] = (byte) Integer.parseInt(s.substring(2 * i, 2 * i + 2), 16);
        return b;
    }

    /** Just enough JSON: objects, arrays, strings, numbers (as Long or Double), true, false, null. */
    static final class Json {
        private final String s;
        private int i;

        private Json(String s) {
            this.s = s;
        }

        static Object read(String text) {
            Json j = new Json(text);
            Object v = j.value();
            j.ws();
            if (j.i != j.s.length()) throw new IllegalArgumentException("trailing text");
            return v;
        }

        static String write(Object v) {
            StringBuilder b = new StringBuilder();
            put(b, v);
            return b.toString();
        }

        private static void put(StringBuilder b, Object v) {
            if (v == null) b.append("null");
            else if (v instanceof String) str(b, (String) v);
            else if (v instanceof Number || v instanceof Boolean) b.append(v);
            else if (v instanceof Map) {
                b.append('{');
                boolean first = true;
                for (Map.Entry<?, ?> e : ((Map<?, ?>) v).entrySet()) {
                    if (!first) b.append(',');
                    first = false;
                    str(b, String.valueOf(e.getKey()));
                    b.append(':');
                    put(b, e.getValue());
                }
                b.append('}');
            } else if (v instanceof List) {
                b.append('[');
                boolean first = true;
                for (Object x : (List<?>) v) {
                    if (!first) b.append(',');
                    first = false;
                    put(b, x);
                }
                b.append(']');
            } else str(b, v.toString());
        }

        private static void str(StringBuilder b, String v) {
            b.append('"');
            for (char c : v.toCharArray()) {
                if (c == '"' || c == '\\') b.append('\\').append(c);
                else if (c < 0x20) b.append(String.format("\\u%04x", (int) c));
                else b.append(c);
            }
            b.append('"');
        }

        private void ws() {
            while (i < s.length() && Character.isWhitespace(s.charAt(i))) i++;
        }

        private Object value() {
            ws();
            if (i >= s.length()) throw new IllegalArgumentException("end of text");
            char c = s.charAt(i);
            if (c == '{') {
                i++;
                Map<String, Object> m = new LinkedHashMap<>();
                ws();
                if (s.charAt(i) == '}') { i++; return m; }
                while (true) {
                    ws();
                    String k = (String) value();
                    ws();
                    expect(':');
                    m.put(k, value());
                    ws();
                    if (s.charAt(i) == ',') { i++; continue; }
                    expect('}');
                    return m;
                }
            }
            if (c == '[') {
                i++;
                List<Object> l = new ArrayList<>();
                ws();
                if (s.charAt(i) == ']') { i++; return l; }
                while (true) {
                    l.add(value());
                    ws();
                    if (s.charAt(i) == ',') { i++; continue; }
                    expect(']');
                    return l;
                }
            }
            if (c == '"') {
                i++;
                StringBuilder b = new StringBuilder();
                while (true) {
                    char d = s.charAt(i++);
                    if (d == '"') return b.toString();
                    if (d != '\\') { b.append(d); continue; }
                    char e = s.charAt(i++);
                    switch (e) {
                        case 'n': b.append('\n'); break;
                        case 't': b.append('\t'); break;
                        case 'r': b.append('\r'); break;
                        case 'b': b.append('\b'); break;
                        case 'f': b.append('\f'); break;
                        case 'u': b.append((char) Integer.parseInt(s.substring(i, i + 4), 16)); i += 4; break;
                        default: b.append(e);
                    }
                }
            }
            if (s.startsWith("true", i)) { i += 4; return Boolean.TRUE; }
            if (s.startsWith("false", i)) { i += 5; return Boolean.FALSE; }
            if (s.startsWith("null", i)) { i += 4; return null; }
            int start = i;
            while (i < s.length() && "+-0123456789.eE".indexOf(s.charAt(i)) >= 0) i++;
            String n = s.substring(start, i);
            if (n.isEmpty()) throw new IllegalArgumentException("unexpected " + c);
            return n.matches("-?\\d+") ? (Object) Long.parseLong(n) : (Object) Double.parseDouble(n);
        }

        private void expect(char c) {
            if (s.charAt(i) != c) throw new IllegalArgumentException("expected " + c);
            i++;
        }
    }
}
