import json
import logging
import os
import re
from urllib.parse import urlsplit

from django.http import HttpResponse, JsonResponse
from django.shortcuts import get_object_or_404, redirect, render
from django.views.decorators.csrf import csrf_exempt
from django.views.decorators.http import require_POST

from .yenrail import Yenrail, YenrailError
from .models import Order

PRICE = 1200
log = logging.getLogger(__name__)


def index(request):
    return render(request, "shop_pay/index.html")


@require_POST
def create(request):
    order = Order.objects.create(amount=PRICE)
    return redirect("order", token=order.token)


def show(request, token):
    order = get_object_or_404(Order, token=token)
    try:
        if order.settle():
            return render(request, "shop_pay/show.html", {"order": order})
        invoice = order.invoice()
    except YenrailError as e:
        log.error("[yenrail] %s %s", e.code, e)
        return HttpResponse("The payment cannot start now. Please open this page again in a moment.", status=503)
    endpoint = os.environ["YENRAIL_ENDPOINT"]
    u = urlsplit(endpoint)
    return render(request, "shop_pay/show.html", {
        "order": order, "invoice": invoice, "sdk": "%s://%s/sdk/yenrail.js" % (u.scheme, u.netloc),
        "button": {"endpoint": endpoint, "invoice": invoice["id"], "locale": "en"},
    })


@csrf_exempt
@require_POST
def webhook(request):
    """WEBHOOK_URL=<this app>/yenrail/webhook on the checkout server. The signature is checked, then the payment is
    read back from the server; the body itself decides nothing."""
    secret = os.environ.get("YENRAIL_HOOK_SECRET", "")
    if not secret or not Yenrail.verify_webhook(request.body, request.headers.get("yenrail-signature", ""), secret):
        return JsonResponse({"ok": False, "error": "bad_signature"}, status=400)
    try:
        event = json.loads(request.body)
    except ValueError:
        event = {}
    data = event.get("data") if isinstance(event.get("data"), dict) else {}
    m = re.fullmatch(r"django-(\d+)", str(data.get("orderId", "")))
    if event.get("type") == "payment.paid" and m:
        order = Order.objects.filter(id=int(m.group(1))).first()
        try:
            if order:
                order.settle()
        except YenrailError as e:
            return JsonResponse({"ok": False, "error": e.code}, status=503)  # the server sends it again later
    return JsonResponse({"ok": True})
