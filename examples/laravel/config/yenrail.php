<?php

// YENRAIL_ENDPOINT: where buyers' browsers reach the checkout server (https://pay.example/pay).
// YENRAIL_API_ENDPOINT: optional, where this app reaches it when that is another address.
return [
    'endpoint' => env('YENRAIL_ENDPOINT', ''),
    'api_endpoint' => env('YENRAIL_API_ENDPOINT') ?: env('YENRAIL_ENDPOINT', ''),
    'api_key' => env('YENRAIL_API_KEY', ''),
    'hook_secret' => env('YENRAIL_HOOK_SECRET', ''),
];
