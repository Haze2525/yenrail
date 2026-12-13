class ShopController < ApplicationController
  PRICE = 1200
  skip_forgery_protection only: :webhook

  def index; end

  def create
    order = Order.create!(amount: PRICE)
    redirect_to order_path(order.token)
  end

  def show
    @order = Order.find_by!(token: params[:token])
    @order.settle!
    return if @order.status == "paid"
    @invoice = @order.invoice!
    @endpoint = Rails.application.config.x.yenrail[:endpoint]
    u = URI(@endpoint)
    @sdk = "#{u.scheme}://#{u.host}#{u.port == u.default_port ? "" : ":#{u.port}"}/sdk/yenrail.js"
  rescue Yenrail::Error => e
    Rails.logger.error("[yenrail] #{e.code} #{e.message}")
    render plain: "The payment cannot start now. Please open this page again in a moment.", status: :service_unavailable
  end

  # WEBHOOK_URL=<this app>/yenrail/webhook on the checkout server. The signature is checked, then the payment is
  # read back from the server; the body itself decides nothing.
  def webhook
    raw = request.raw_post
    cfg = Rails.application.config.x.yenrail
    unless cfg[:hook_secret].present? && Yenrail.verify_webhook(raw, request.headers["yenrail-signature"], cfg[:hook_secret])
      return render json: { ok: false, error: "bad_signature" }, status: :bad_request
    end
    event = JSON.parse(raw) rescue {}
    data = event["data"].is_a?(Hash) ? event["data"] : {}
    if event["type"] == "payment.paid" && (m = data["orderId"].to_s.match(/\Arails-(\d+)\z/))
      order = Order.find_by(id: m[1].to_i)
      begin
        order&.settle!
      rescue Yenrail::Error => e
        return render json: { ok: false, error: e.code }, status: :service_unavailable # the server sends it again later
      end
    end
    render json: { ok: true }
  end
end
