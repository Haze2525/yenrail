require Rails.root.join("lib/yenrail").to_s

# YENRAIL_ENDPOINT: where buyers' browsers reach the checkout server (https://pay.example/pay).
# YENRAIL_API_ENDPOINT: optional, where this app reaches it when that is another address.
Rails.application.config.x.yenrail = {
  endpoint: ENV.fetch("YENRAIL_ENDPOINT", ""),
  client: Yenrail.new(ENV["YENRAIL_API_ENDPOINT"].presence || ENV.fetch("YENRAIL_ENDPOINT", ""), ENV.fetch("YENRAIL_API_KEY", "")),
  hook_secret: ENV.fetch("YENRAIL_HOOK_SECRET", ""),
}
