import os
import secrets

from django.db import models

from .yenrail import Yenrail


def client():
    # YENRAIL_API_ENDPOINT: optional, where this app reaches the checkout server when that is another address
    return Yenrail(os.environ.get("YENRAIL_API_ENDPOINT") or os.environ["YENRAIL_ENDPOINT"], os.environ["YENRAIL_API_KEY"])


class Order(models.Model):
    token = models.CharField(max_length=64, unique=True, default=secrets.token_hex)
    amount = models.PositiveIntegerField()
    status = models.CharField(max_length=16, default="pending")
    invoice_id = models.CharField(max_length=64, blank=True)
    payment_id = models.CharField(max_length=64, blank=True)
    created_at = models.DateTimeField(auto_now_add=True)

    @property
    def ref(self):
        return "django-%d" % self.id

    def invoice(self):
        """The order's invoice; opening the page again returns the same one (the idempotency key is the order's)."""
        inv = client().create_invoice({"amount": str(self.amount), "orderId": self.ref, "memo": "Order %d" % self.id, "expiresInMinutes": 60}, idempotency_key="%s-%d" % (self.ref, self.amount))
        if self.invoice_id != inv["id"]:
            Order.objects.filter(id=self.id).update(invoice_id=inv["id"])
        return inv

    def settle(self):
        """Paid only when the checkout server holds a paid payment for this order, in full. Read from the server, never
        from a request. One UPDATE from pending, so the webhook and the buyer's page cannot both mark it."""
        if self.status == "paid":
            return True
        listing = client().payments(orderId=self.ref, status="paid", limit=20)
        for p in listing.get("data", []):
            if p.get("status") == "paid" and p.get("orderId") == self.ref and p.get("amount") == str(self.amount):
                Order.objects.filter(id=self.id, status="pending").update(status="paid", payment_id=p["id"])
                self.refresh_from_db()
                return self.status == "paid"
        return False
