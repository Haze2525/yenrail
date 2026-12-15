# 10 分で動かす（どの言語のお店でも）

自社のサイトが PHP でも Java でも、支払いサーバーを 1 つ動かして HTTP で話すだけです。Node のコードは書きません。まず練習用の網（Polygon Amoy・`CHAIN_ID=80002`）で通してください。**本物のお金を通すのは、外部の監査と法務の確認の後です**（[LEGAL.ja.md](LEGAL.ja.md)）。

## 全体の形

```
買う人のブラウザ ──(署名 1 回)──▶ 支払いサーバー（Yenrail serve）──(ガス代を払って届ける)──▶ チェーン
        ▲                                   ▲    │                                   │
   支払いボタン                    請求を作る│    │Webhook（支払い済み）                │ JPYC が買う人の財布から
   （自社のページ）                         │    ▼                                   ▼ お店の財布へ直接動く
                                      自社のサーバー（PHP など）
```

支払いサーバーが持つ鍵は、ガス代だけが入った財布の鍵です。お店の売上を動かす鍵（復元フレーズ）はサーバーに置きません。

## 1. 受け取りの鍵を作る（手元の PC で）

```sh
npx yenrail receiving-key phrase.txt
```

`phrase.txt` は 12 語か 24 語の復元フレーズを書いたファイルです（オフラインで保管します）。出てきた `xpub…` をサーバーに渡します。サーバーはこれで注文ごとのアドレスを作れますが、お金は動かせません。

## 2. 設定を書く

`.env.example` を `.env` に写して埋めます。最低限は次の 5 つです（`RPC_URL` は空でも動きます）。

```
RPC_URL=（空なら、確かめ済みの公開ノードを使います。自分のノードを足すならカンマ区切りで。1 つが断ると次へ回ります）
CHAIN_ID=137
GAS_WALLET_KEY=0x…（ガス代だけを入れた財布の鍵。本番は GAS_WALLET_KEY_FILE でファイルから）
API_KEY=…（自社のサーバーが送る鍵。16 文字以上）
PAYEE_XPUB=xpub…（手順 1 の物）
PAY_ORIGINS=https://shop.example（支払いボタンを置く自社サイトのオリジン）
```

領収書を出すなら `ISSUER_NAME` と `ISSUER_REGISTRATION_NUMBER`（T と 13 桁）も。

`RPC_URL` を空にすると、2026-12-15 に確かめた公開ノードを順に使います（`server/rpc.cjs` の `DEFAULT_RPC`）。Polygon は tenderly・quiknode・drpc・publicnode、Amoy は tenderly・publicnode・drpc です。同じ日に試した残りの 7 つ（polygon-rpc.com・ankr・1rpc ほか）は止まっているか断りました。

公開ノードには、それぞれ制限があります。少し前のブロックの状態を読むと断るものや、ログを一度に 100 ブロックまでしか読めないものがあります。支払いサーバーは、断られた呼び出しを次のノードへ回し、ログは読める大きさに区切って読み直します。それでも公開ノードは、ある日から制限を変えることがあります。本物のお金を受け取るなら、自分で契約したノード（無料の枠があるものが多い）を `RPC_URL` の 1 つ目に置き、公開ノードを後ろに並べてください。

## 3. 動かす

```sh
npx yenrail serve
```

コンテナなら `docker build -t yenrail . && docker run --rm -p 8787:8787 --env-file .env -v yenrail-data:/data yenrail`。2 台で動かす形（1 台が待機して引き継ぐ）は `docker-compose.yml`。前段に TLS のプロキシを置きます。以下では `https://pay.example` で届くとします。

確かめ: `curl https://pay.example/readyz` が `{"ok":true}`。

## 4. 請求を作る（自社のサーバーから）

```sh
curl -X POST https://pay.example/pay/v1/invoices \
  -H "Authorization: Bearer $API_KEY" -H "Content-Type: application/json" -H "Idempotency-Key: order-1001" \
  -d '{"amount":"1200","orderId":"order-1001","memo":"ボイスパック","taxRate":10}'
```

返ってきた `id`（`inv_…`）をページに渡します。`Idempotency-Key` を付けておくと、返事が届かなかった時に同じ依頼を送り直しても請求は 1 つです。金額は税込みの文字列で、1 JPYC = 1 円です。

PHP なら `examples/php/yenrail.php` を置くだけです（依存なし）。

```php
require 'yenrail.php';
$pay = new Yenrail('https://pay.example/pay', getenv('YENRAIL_API_KEY'));
$invoice = $pay->createInvoice(['amount' => '1200', 'orderId' => $orderId, 'taxRate' => 10], 'order-' . $orderId);
```

## 5. 支払いボタンを置く（自社のページ）

```html
<div id="pay"></div>
<script src="https://pay.example/sdk/yenrail.js"></script>
<script>
  Yenrail.checkoutButton('#pay', {
    endpoint: 'https://pay.example/pay',
    invoice: '<?= htmlspecialchars($invoice["id"]) ?>',
    locale: 'ja',
    receipt: true,                                   // 支払いの後に領収書へのリンクを出す
    onPaid: function () { location.href = '/thanks'; }
  });
</script>
```

買う人は財布で 1 回署名するだけで、ガス代は払いません。ページに API の鍵を書かないでください（請求の ID だけを渡します）。

## 6. 支払いを知る（自社のサーバーで）

`.env` に `WEBHOOK_URL` と `WEBHOOK_SECRET` を書くと、支払いのたびに届きます。**署名を確かめ、支払いを読み直してから**商品を渡します。

```php
$raw = file_get_contents('php://input');
if (!Yenrail::verifyWebhook($raw, $_SERVER['HTTP_YENRAIL_SIGNATURE'] ?? '', getenv('YENRAIL_HOOK_SECRET'))) { http_response_code(400); exit; }
$event = json_decode($raw, true);
if ($event['type'] === 'payment.paid') {
    $p = $pay->payment($event['data']['id']);           // 通知は合図。正は読み直した値
    if ($p['status'] === 'paid') { /* 注文 $p['orderId'] を支払い済みに。同じ $event['id'] は 1 回だけ処理する */ }
}
http_response_code(200);
```

- 2xx を返すまで再送されます（10 秒・1 分・5 分・30 分・2 時間。再起動をまたいでも続きます）。
- 受け取れなかった分は `GET /pay/v1/events` で読み直せます。Webhook を使わず、これを定期的に読む形でも動きます。
- Node の見本は `examples/webhook-receiver.cjs`。

## 7. 返金する

```sh
npx yenrail refund --api https://pay.example/pay --key-file api-key.txt --payment inv_… --amount 500 --reason "1 行の誤り" --phrase phrase.txt
```

手元の PC で実行します。サーバーが作った下書き（宛先は元の支払い人・上限は支払った額）を、支払われたアドレスの鍵で署名して送ります。`--dry-run` で中身だけ確かめられます。手数料を取る設定では、注文のアドレスに入るのは金額から手数料を引いた額なので、全額の返金は「そのアドレスから入っている分 + 別の財布（`--wallet-key`）から残り」の 2 回になります。

## 8. 本番の前に

- [ ] 練習用の網で、支払い・Webhook・返金・領収書を一通り通した
- [ ] 自社の事業での法令を確かめた（[LEGAL.ja.md](LEGAL.ja.md) の 9）
- [ ] ガス代の財布は少額だけ。鍵はファイル（秘密の管理の仕組み）から渡している
- [ ] 復元フレーズはサーバーに無い・オフラインに 2 か所
- [ ] `RPC_URL` は 2 つ以上・保存先のバックアップを取っている（[OPERATIONS.md](OPERATIONS.md)）
- [ ] `GET /pay/v1/metrics` を監視に入れ、`shop.problem` と `shop.gas_low` の通知を受ける先を決めた
- [ ] 特定商取引法の表示に支払方法を足した・経理と領収書の様式を決めた（[ACCOUNTING.ja.md](ACCOUNTING.ja.md)）
- [ ] 支払う財布が資産凍結などの対象でないかの照合を決めた: `DENYLIST_FILE`（アドレスを 1 行ずつ書いたファイル）か `SCREEN_URL`（自社の照合の窓口。答えが無い時は支払いを通さない）

API の全部は [API.md](API.md) と [openapi.json](openapi.json)、審査向けの答えは [SECURITY-CHECKSHEET.ja.md](SECURITY-CHECKSHEET.ja.md)。
