# yenrail marketplace for Ruby (Rails, Sinatra, plain Ruby): one file, standard library only.
# Talks to the marketplace server (npx yenrail market). Keep the API key on the server, never in a page.
#
#   require_relative "yenrail_market"
#   market = YenrailMarket.new("https://market.example", ENV.fetch("YENRAIL_API_KEY"))
#   token = market.session(current_user.id.to_s)["token"]   # give it to the user's page (Yenrail.marketPanel)
#   deal = market.create_deal(orderId: "A-1", payerId: "42", payeeId: "7", amount: "10000")
#   YenrailMarket.verify_webhook(request.raw_post, request.headers["Yenrail-Signature"], ENV.fetch("YENRAIL_HOOK_SECRET"))
require "json"
require "net/http"
require "openssl"
require "uri"
require "erb"

class YenrailMarketError < StandardError
  attr_reader :code, :status

  def initialize(message, code, status)
    super(message)
    @code = code
    @status = status
  end
end

class YenrailMarket
  def initialize(base, api_key, timeout: 15)
    @base = base.to_s.sub(%r{/+\z}, "")
    @key = api_key
    @timeout = timeout
  end

  # A short-lived sign-in for one of your users' pages.
  def session(user_id, minutes: nil)
    body = { userId: user_id.to_s }
    body[:minutes] = minutes if minutes
    call(:post, "/v1/sessions", body)
  end

  def user(user_id) = call(:get, "/v1/users/#{q(user_id)}")

  # orderId, payerId, payeeId, amount (a string); optionally fee, deliverDays, reviewDays, revisionDays, rejects, offerDays, metadata.
  # The same request again (after a timeout) returns the same deal.
  def create_deal(data) = call(:post, "/v1/deals", data)

  def deal(id) = call(:get, "/v1/deals/#{q(id)}")

  def deal_by_order(order_id) = call(:get, "/v1/deals?orderId=#{q(order_id)}")

  # Before the money is in only.
  def cancel_deal(id) = call(:post, "/v1/deals/#{q(id)}/cancel", {})

  def events(query = {}) = call(:get, "/v1/events" + (query.empty? ? "" : "?" + URI.encode_www_form(query)))

  # True if raw_body (exactly as received) was signed with secret (or one of [new, old]) within the tolerance.
  def self.verify_webhook(raw_body, header, secret, tolerance: 300)
    t = nil
    sigs = []
    header.to_s.split(",").each do |part|
      k, v = part.strip.split("=", 2)
      next unless v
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
      sigs.each { |got| ok = true if OpenSSL.fixed_length_secure_compare(want, got) }
    end
    ok
  end

  private

  def q(s) = ERB::Util.url_encode(s.to_s)

  def call(method, path, body = nil)
    uri = URI(@base + path)
    req = (method == :post ? Net::HTTP::Post : Net::HTTP::Get).new(uri)
    req["Authorization"] = "Bearer #{@key}"
    req["Accept"] = "application/json"
    if body
      req["Content-Type"] = "application/json"
      req.body = JSON.generate(body)
    end
    begin
      res = Net::HTTP.start(uri.host, uri.port, use_ssl: uri.scheme == "https", open_timeout: @timeout, read_timeout: @timeout) { |h| h.request(req) }
    rescue StandardError => e
      raise YenrailMarketError.new("yenrail was not reached: #{e.message}", "network", 0)
    end
    parsed = begin
      JSON.parse(res.body)
    rescue StandardError
      nil
    end
    status = res.code.to_i
    unless status.between?(200, 299) && parsed.is_a?(Hash)
      err = parsed.is_a?(Hash) && parsed["error"].is_a?(Hash) ? parsed["error"] : {}
      raise YenrailMarketError.new(err["message"] || "HTTP #{status}", err["code"] || "http_#{status}", status)
    end
    parsed
  end
end
