"""yenrail marketplace for Python (Django, Flask, FastAPI, plain Python): one file, standard library only.

Talks to the marketplace server (npx yenrail market). Keep the API key on the server, never in a page.

    market = YenrailMarket("https://market.example", os.environ["YENRAIL_API_KEY"])
    token = market.session(str(user.id))["token"]          # give it to the user's page (Yenrail.marketPanel)
    deal = market.create_deal({"orderId": "A-1", "payerId": "42", "payeeId": "7", "amount": "10000"})
    YenrailMarket.verify_webhook(request.body, request.headers.get("yenrail-signature", ""), os.environ["YENRAIL_HOOK_SECRET"])
"""
import hashlib
import hmac
import json
import re
import time
import urllib.error
import urllib.parse
import urllib.request


class YenrailMarketError(Exception):
    def __init__(self, message, code, status):
        super().__init__(message)
        self.code = code
        self.status = status


class YenrailMarket:
    def __init__(self, base, api_key, timeout=15):
        self.base = str(base).rstrip("/")
        self.key = api_key
        self.timeout = timeout

    def session(self, user_id, minutes=None):
        """A short-lived sign-in for one of your users' pages."""
        body = {"userId": str(user_id)}
        if minutes:
            body["minutes"] = minutes
        return self._call("POST", "/v1/sessions", body)

    def user(self, user_id):
        return self._call("GET", "/v1/users/" + _q(user_id))

    def create_deal(self, data):
        """data: orderId, payerId, payeeId, amount (a string); optionally fee, deliverDays, reviewDays, revisionDays,
        rejects, offerDays, metadata. The same request again (after a timeout) returns the same deal."""
        return self._call("POST", "/v1/deals", data)

    def deal(self, deal_id):
        return self._call("GET", "/v1/deals/" + _q(deal_id))

    def deal_by_order(self, order_id):
        return self._call("GET", "/v1/deals?orderId=" + _q(order_id))

    def cancel_deal(self, deal_id):
        """Before the money is in only."""
        return self._call("POST", "/v1/deals/%s/cancel" % _q(deal_id), {})

    def events(self, **query):
        return self._call("GET", "/v1/events" + ("?" + urllib.parse.urlencode(query) if query else ""))

    @staticmethod
    def verify_webhook(raw_body, header, secret, tolerance=300):
        """True if raw_body (bytes or str, exactly as received) was signed with secret (or one of [new, old])."""
        if isinstance(raw_body, bytes):
            raw_body = raw_body.decode("utf-8")
        t = None
        sigs = []
        for part in str(header or "").split(","):
            k, _, v = part.strip().partition("=")
            if k == "t" and v.isdigit():
                t = int(v)
            elif k == "v1" and re.fullmatch(r"[0-9a-f]{64}", v) and len(sigs) < 5:
                sigs.append(v)
        if t is None or not sigs or abs(time.time() - t) > tolerance:
            return False
        ok = False
        for s in secret if isinstance(secret, (list, tuple)) else [secret]:
            if not isinstance(s, str) or not s:
                continue
            want = hmac.new(s.encode(), ("%d.%s" % (t, raw_body)).encode(), hashlib.sha256).hexdigest()
            for got in sigs:
                if hmac.compare_digest(want, got):
                    ok = True
        return ok

    def _call(self, method, path, body=None):
        headers = {"Authorization": "Bearer " + self.key, "Accept": "application/json"}
        data = None
        if body is not None:
            headers["Content-Type"] = "application/json"
            data = json.dumps(body, ensure_ascii=False).encode()
        req = urllib.request.Request(self.base + path, data=data, headers=headers, method=method)
        try:
            with urllib.request.urlopen(req, timeout=self.timeout) as res:
                status, text = res.status, res.read()
        except urllib.error.HTTPError as e:
            status, text = e.code, e.read()
        except Exception as e:
            raise YenrailMarketError("yenrail was not reached: %s" % e, "network", 0)
        try:
            parsed = json.loads(text)
        except ValueError:
            parsed = None
        if not (200 <= status <= 299) or not isinstance(parsed, dict):
            err = parsed.get("error") if isinstance(parsed, dict) and isinstance(parsed.get("error"), dict) else {}
            raise YenrailMarketError(err.get("message") or "HTTP %d" % status, err.get("code") or "http_%d" % status, status)
        return parsed


def _q(s):
    return urllib.parse.quote(str(s), safe="")
