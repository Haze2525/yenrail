<?php

namespace App\Models;

use Illuminate\Database\Eloquent\Model;
use Illuminate\Support\Str;

require_once base_path('lib/yenrail.php');

class Order extends Model
{
    protected $fillable = ['amount'];

    protected static function booted(): void
    {
        static::creating(fn (Order $o) => $o->token = $o->token ?: Str::random(32));
    }

    public static function client(): \Yenrail
    {
        return new \Yenrail(config('yenrail.api_endpoint'), config('yenrail.api_key'));
    }

    public function ref(): string
    {
        return 'laravel-' . $this->id;
    }

    /** The order's invoice; opening the page again returns the same one (the idempotency key is the order's). */
    public function invoice(): array
    {
        $inv = self::client()->createInvoice(['amount' => (string) $this->amount, 'orderId' => $this->ref(), 'memo' => 'Order ' . $this->id, 'expiresInMinutes' => 60], $this->ref() . '-' . $this->amount);
        if ($this->invoice_id !== $inv['id']) {
            $this->forceFill(['invoice_id' => $inv['id']])->save();
        }

        return $inv;
    }

    /**
     * Paid only when the checkout server holds a paid payment for this order, in full. Read from the server, never
     * from a request. One UPDATE from pending, so the webhook and the buyer's page cannot both mark it.
     */
    public function settle(): bool
    {
        if ($this->status === 'paid') {
            return true;
        }
        $list = self::client()->payments(['orderId' => $this->ref(), 'status' => 'paid', 'limit' => 20]);
        foreach ($list['data'] ?? [] as $p) {
            if (($p['status'] ?? '') === 'paid' && ($p['orderId'] ?? '') === $this->ref() && ($p['amount'] ?? '') === (string) $this->amount) {
                self::where('id', $this->id)->where('status', 'pending')->update(['status' => 'paid', 'payment_id' => $p['id']]);
                $this->refresh();

                return $this->status === 'paid';
            }
        }

        return false;
    }
}
