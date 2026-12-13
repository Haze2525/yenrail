Rails.application.routes.draw do
  root "shop#index"
  post "orders" => "shop#create"
  get "orders/:token" => "shop#show", as: :order
  post "yenrail/webhook" => "shop#webhook"
end
