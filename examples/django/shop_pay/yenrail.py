"""yenrail for Python (Django, Flask, FastAPI, plain Python): one file, standard library only.

The same calls as examples/php/yenrail.php. Keep the API key on the server, never in a page.

    pay = Yenrail("https://pay.example/pay", os.environ["YENRAIL_API_KEY"])
    inv = pay.create_invoice({"amount": "1200", "orderId": "A-1"}, idempotency_key="A-1")
    Yenrail.verify_webhook(request.body, request.headers.get("yenrail-signature", ""), os.environ["YENRAIL_HOOK_SECRET"])
"""
import hashlib
import hmac
import json
import re
import time
import urllib.error
import urllib.parse
import urllib.request


class YenrailError(Exception):
    def __init__(self, message, code, status):
        super().__init__(message)
        self.code = code
        self.status = status


class Yenrail:
    def __init__(self, endpoint, api_key, timeout=15):
        """endpoint: where the checkout is mounted, e.g. https://pay.example/pay"""
        self.base = str(endpoint).rstrip("/") + "/v1"
        self.key = api_key
        self.timeout = timeout

    def create_invoice(self, data, idempotency_key=None):
        """data: amount (a string, tax included), orderId, memo, expiresInMinutes, taxRate, items, metadata, customer.
        Give idempotency_key (your order number is a good one): a retry after a timeout returns the same invoice."""
        return self._call("POST", "/invoices", data, idempotency_key)

    def cancel_invoice(self, invoice_id):
        return self._call("POST", "/invoices/%s/cancel" % _q(invoice_id), {})

    def payment(self, payment_id):
        """One payment (an invoice keeps its id from open to paid). Read it back before handing over anything costly."""
        return self._call("GET", "/payments/%s" % _q(payment_id))

    def payments(self, **query):
        """Payments, newest first. query: status, orderId, from, to, payer, q, limit, startingAfter."""
        return self._call("GET", "/payments" + ("?" + urllib.parse.urlencode(query) if query else ""))

    def create_refund(self, payment_id, amount=None, reason="", idempotency_key=None):
        """Prepares a refund; the shop's wallet signs it (npx yenrail refund). This server cannot send the shop's money."""
        body = {"payment": payment_id, "reason": reason}
        if amount is not None:
            body["amount"] = amount
        return self._call("POST", "/refunds", body, idempotency_key)

    def receipt(self, payment_id):
        return self._call("GET", "/payments/%s/receipt" % _q(payment_id))

    def events(self, **query):
        return self._call("GET", "/events" + ("?" + urllib.parse.urlencode(query) if query else ""))

    @staticmethod
    def verify_webhook(raw_body, header, secret, tolerance=300):
        """True if raw_body (bytes or str, exactly as received) was signed with secret within tolerance seconds.
        secret may be a list while you change it: [new, old]. Header: "t=<unix seconds>,v1=<hex>[,v1=<hex>]"."""
        if isinstance(raw_body, bytes):
            raw_body = raw_body.decode("utf-8")
        t = None
        sigs = []
        for part in str(header or "").split(","):
            k, _, v = part.strip().partition("=")
            if not v:
                continue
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
                    ok = True  # every pair is compared
        return ok

    def _call(self, method, path, body=None, idempotency_key=None):
        headers = {"Authorization": "Bearer " + self.key, "Accept": "application/json"}
        data = None
        if method == "POST":
            headers["Content-Type"] = "application/json"
            if idempotency_key:
                headers["Idempotency-Key"] = idempotency_key
            data = json.dumps(body if body is not None else {}, ensure_ascii=False).encode()
        req = urllib.request.Request(self.base + path, data=data, headers=headers, method=method)
        try:
            with urllib.request.urlopen(req, timeout=self.timeout) as res:
                status, text = res.status, res.read()
        except urllib.error.HTTPError as e:
            status, text = e.code, e.read()
        except Exception as e:  # the answer was lost: with an idempotency key it is safe to send the same request again
            raise YenrailError("yenrail was not reached: %s" % e, "network", 0)
        try:
            parsed = json.loads(text)
        except ValueError:
            parsed = None
        if not (200 <= status <= 299) or not isinstance(parsed, dict):
            err = parsed.get("error") if isinstance(parsed, dict) and isinstance(parsed.get("error"), dict) else {}
            raise YenrailError(err.get("message") or "HTTP %d" % status, err.get("code") or "http_%d" % status, status)
        return parsed


def _q(s):
    return urllib.parse.quote(str(s), safe="")
