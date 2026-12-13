class Order < ApplicationRecord
  before_validation { self.token ||= SecureRandom.hex(16) }

  def ref
    "rails-#{id}"
  end

  def client
    Rails.application.config.x.yenrail[:client]
  end

  # The order's invoice; opening the page again returns the same one (the idempotency key is the order's).
  def invoice!
    inv = client.create_invoice({ amount: amount.to_s, orderId: ref, memo: "Order #{id}", expiresInMinutes: 60 }, idempotency_key: "#{ref}-#{amount}")
    update_column(:invoice_id, inv["id"]) if invoice_id != inv["id"]
    inv
  end

  # Paid only when the checkout server holds a paid payment for this order, in full. Read from the server, never
  # from a request. One UPDATE from pending, so the webhook and the buyer's page cannot both mark it.
  def settle!
    return true if status == "paid"
    list = client.payments(orderId: ref, status: "paid", limit: 20)
    p = Array(list["data"]).find { |x| x["status"] == "paid" && x["orderId"] == ref && x["amount"] == amount.to_s }
    return false unless p
    Order.where(id: id, status: "pending").update_all(status: "paid", payment_id: p["id"], updated_at: Time.current)
    reload
    status == "paid"
  end
end
