<!doctype html>
<html><head><meta charset="utf-8"><title>Order {{ $order->id }}</title></head>
<body>
<h1>Order {{ $order->id }}</h1>
@if ($order->status === 'paid')
  <p id="state">Paid. Thank you.</p>
@else
  <p id="state">Pay {{ number_format($order->amount) }} yen in JPYC.</p>
  <div id="pay" data-invoice="{{ $invoice['id'] }}"></div>
  <script src="{{ $sdk }}"></script>
  <script>
    Yenrail.checkoutButton('#pay', {
      endpoint: @json($endpoint),
      invoice: @json($invoice['id']),
      locale: 'en',
      onPaid: function () { window.location.reload(); }
    });
  </script>
@endif
</body></html>
