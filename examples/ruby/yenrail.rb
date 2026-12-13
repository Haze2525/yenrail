# frozen_string_literal: true

# yenrail for Ruby (Rails, Sinatra, plain Ruby): one file, standard library only (net/http, json, openssl).
# The same calls as examples/php/yenrail.php. Keep the API key on the server, never in a page.
#
#   pay = Yenrail.new("https://pay.example/pay", ENV.fetch("YENRAIL_API_KEY"))
#   inv = pay.create_invoice({ amount: "1200", orderId: "A-1" }, idempotency_key: "A-1")
#   Yenrail.verify_webhook(request.raw_post, request.headers["yenrail-signature"], ENV["YENRAIL_HOOK_SECRET"])
require "json"
require "net/http"
require "openssl"
require "uri"

class Yenrail
  class Error < StandardError
    attr_reader :code, :status

    def initialize(message, code, status)
      super(message)
      @code = code
      @status = status
    end
  end

  # endpoint: where the checkout is mounted, e.g. https://pay.example/pay
  def initialize(endpoint, api_key, timeout: 15)
    @base = URI(endpoint.to_s.sub(%r{/+\z}, "") + "/v1")
    @key = api_key
    @timeout = timeout
  end

  # input: amount (a string, tax included), orderId, memo, expiresInMinutes, taxRate, items, metadata, customer.
  # Give idempotency_key (your order number is a good one): a retry after a timeout returns the same invoice.
  def create_invoice(input, idempotency_key: nil)
    call(:post, "/invoices", input, idempotency_key)
  end

  def cancel_invoice(id)
    call(:post, "/invoices/#{esc(id)}/cancel", {})
  end

  # One payment (an invoice keeps its id from open to paid). Read it back before handing over anything costly.
  def payment(id)
    call(:get, "/payments/#{esc(id)}")
  end

  # Payments, newest first. query: status, orderId, from, to, payer, q, limit, startingAfter.
  def payments(query = {})
    call(:get, "/payments" + (query.empty? ? "" : "?" + URI.encode_www_form(query)))
  end

  # Prepares a refund; the shop's wallet signs it (npx yenrail refund). This server cannot send the shop's money.
  def create_refund(payment_id, amount: nil, reason: "", idempotency_key: nil)
    body = { payment: payment_id, reason: reason }
    body[:amount] = amount unless amount.nil?
    call(:post, "/refunds", body, idempotency_key)
  end

  def receipt(payment_id)
    call(:get, "/payments/#{esc(payment_id)}/receipt")
  end

  def events(query = {})
    call(:get, "/events" + (query.empty? ? "" : "?" + URI.encode_www_form(query)))
  end

  # True if raw_body (exactly as received) was signed with secret within tolerance seconds.
  # secret may be a list while you change it: [new, old]. Header: "t=<unix seconds>,v1=<hex>[,v1=<hex>]".
  def self.verify_webhook(raw_body, header, secret, tolerance: 300)
    t = nil
    sigs = []
    header.to_s.split(",").each do |part|
      k, v = part.strip.split("=", 2)
      next if v.nil?
      if k == "t" && v.match?(/\A\d+\z/)
        t = v.to_i
      elsif k == "v1" && v.match?(/\A[0-9a-f]{64}\z/) && sigs.size < 5
        sigs << v
      end
    end
    return false if t.nil? || sigs.empty? || (Time.now.to_i - t).abs > tolerance

    ok = false
    Array(secret).each do |s|
      next unless s.is_a?(String) && !s.empty?
      want = OpenSSL::HMAC.hexdigest("SHA256", s, "#{t}.#{raw_body}")
      sigs.each { |got| ok = true if OpenSSL.fixed_length_secure_compare(want, got) } # every pair is compared
    end
    ok
  end

  private

  def esc(s)
    URI.encode_www_form_component(s.to_s)
  end

  def call(method, path, body = nil, idempotency_key = nil)
    uri = URI(@base.to_s + path)
    req = method == :post ? Net::HTTP::Post.new(uri) : Net::HTTP::Get.new(uri)
    req["Authorization"] = "Bearer #{@key}"
    req["Accept"] = "application/json"
    if method == :post
      req["Content-Type"] = "application/json"
      req["Idempotency-Key"] = idempotency_key if idempotency_key && !idempotency_key.empty?
      req.body = JSON.generate(body || {})
    end
    begin
      res = Net::HTTP.start(uri.host, uri.port, use_ssl: uri.scheme == "https", open_timeout: 5, read_timeout: @timeout) { |h| h.request(req) }
    rescue StandardError => e
      # the answer was lost: with an idempotency key it is safe to send the same request again
      raise Error.new("yenrail was not reached: #{e.message}", "network", 0)
    end
    json = begin
      JSON.parse(res.body.to_s)
    rescue JSON::ParserError
      nil
    end
    status = res.code.to_i
    unless status.between?(200, 299) && json.is_a?(Hash)
      err = json.is_a?(Hash) && json["error"].is_a?(Hash) ? json["error"] : {}
      raise Error.new(err["message"] || "HTTP #{status}", err["code"] || "http_#{status}", status)
    end
    json
  end
end
