<?php

use App\Http\Controllers\ShopController;
use Illuminate\Foundation\Http\Middleware\PreventRequestForgery;
use Illuminate\Foundation\Http\Middleware\ValidateCsrfToken;
use Illuminate\Support\Facades\Route;

Route::get('/', [ShopController::class, 'index']);
Route::post('/orders', [ShopController::class, 'create']);
Route::get('/orders/{token}', [ShopController::class, 'show'])->name('order');
Route::post('/yenrail/webhook', [ShopController::class, 'webhook'])->withoutMiddleware([PreventRequestForgery::class, ValidateCsrfToken::class]); // Laravel 13 names it PreventRequestForgery; 11 and 12 ValidateCsrfToken
