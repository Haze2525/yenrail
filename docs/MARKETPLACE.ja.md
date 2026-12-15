# 利用者どうしの預かり払いを、ほかのサイトに組み込む

マーケットプレイスのサーバー（`server/marketplace.cjs`）は、サイトの利用者どうしの JPYC の預かり払い（依頼者が払い、納品と検収のあとに受け手へ届く）を HTTP で使えるようにします。サイトの言語は問いません。お金はサイトにもこのサーバーにも入らず、依頼者の財布から契約へ、契約から受け手の財布へ直接動きます。

本物のお金で使う前に、サイトの国・事業での法令を確かめてください（`docs/LEGAL.ja.md`）。

## 1. サーバーを立てる

```sh
npx yenrail market
```

`.env` に書く主な設定（全部は `server/market-standalone.cjs` の先頭）:

| 設定 | 中身 |
|---|---|
| `RPC_URL`, `CHAIN_ID` | ノードと鎖（137 = Polygon、80002 = Amoy の試験網） |
| `GAS_WALLET_KEY` | 届ける係の鍵（ガス代を払うだけ。お金は持たせない） |
| `ESCROW` | ServiceEscrow 契約のアドレス |
| `API_KEY` | サイトのサーバーが送る鍵（16 文字以上） |
| `STORE` | `sqlite:./data/market.db`（既定）か `postgres://…` |
| `MARKET_ORIGINS` | サイトの画面のオリジン（`https://site.example`） |
| `WEBHOOK_URL`, `WEBHOOK_SECRET` | 出来事の知らせの宛先と署名の鍵 |
| `FEE_RATE`, `FEE_FIXED`, `FEE_RECIPIENT` | 受け手の受け取りから引く手数料。例: `FEE_RATE=1`、`FEE_FIXED=1` で「1 円 + 1%」 |
| `FEE_TIERS` | `FEE_RATE` の代わりに、代金の段ごとの率。`0:10,10000:5` で「1 万円までは 10%、超えた分は 5%」。所得税と同じく、超えた分にだけ次の率がかかるので、境目で手数料が逆転しない |
| `FEE_MIN`, `FEE_MAX` | 手数料の下限と上限 |
| `BUYER_FEE_RATE`, `BUYER_FEE_FIXED`, `BUYER_FEE_TIERS`, `BUYER_FEE_MIN`, `BUYER_FEE_MAX` | 依頼者が代金に上乗せして払う手数料（書き方は上と同じ）。依頼者が払う額は「代金 + これ」 |
| `CONSENT_VERSION`, `CONSENT_FILE` | 使う前に同意してもらう項目（1 行 1 項目）。版を上げると全員にもう一度聞く |
| `ELIGIBLE_URL` | サイト自身の「この人は使ってよいか」の判定。答えが無ければ断る |

取引ごとに変える: サイトのサーバーが取引を作る時に `fee`（受け手から引く分）と `buyerFee`（上乗せ分）を送ると、その取引だけ決まりの代わりにその額を使います（`"0"` で無料）。会員の等級や販促での割引、カテゴリごとの率はサイト側で計算して渡してください。手数料が受け手の受け取りを 0 以下にする取引は、黙って手数料を 0 にせず `fee_too_high` で断ります。取引の表示には `price`（代金）、`buyerFee`、`sellerFee`、`fee`（合計）、`payeeReceives`（全額が受け手へ渡った時に受け取る額）が並びます。

作者の手数料: 契約を置くときに `PROJECT_RECIPIENT` と `PROJECT_FEE`（例: 1）を決めると、取引ごとの手数料の中から作者へその額が回ります（後から変えられない）。サーバーはこの額を契約から読み、サイトの手数料に足します。取引がどう終わってもかかります。取り消しや返金で代金が依頼者に戻る時も、この額は戻りません（カードの決済手数料と同じ扱い）。その分は戻る額から引かれます。

受け手のプライバシー: パスキーの財布で登録すると、財布がサイトに「受け取りの公開鍵」を渡します（サイトごとに別の鍵）。サイトは取引ごとに新しい受け取りアドレスを作り、同意・納品・受け取りはそのアドレスで行われます。チェーンの上では、受け手の取引どうしも、登録した財布ともつながりません。秘密鍵を持つのは財布だけです。見えたままなのは依頼者のアドレス・額・時刻です。

## 2. サイトのサーバーから呼ぶ

言語ごとに 1 ファイルの部品があります（依存なし・知らせの署名の確かめつき）。

| 言語 | ファイル |
|---|---|
| Node | `examples/market/node/yenrail-market.mjs` |
| Python | `examples/market/python/yenrail_market.py` |
| PHP | `examples/market/php/YenrailMarket.php` |
| Ruby | `examples/market/ruby/yenrail_market.rb` |
| Java | `examples/market/java/YenrailMarket.java` |
| Go | `examples/market/go/yenrail/market.go` |
| C# (.NET) | `examples/market/csharp/YenrailMarket.cs` |

PHP の例:

```php
$market = new YenrailMarket('https://market.example', getenv('YENRAIL_API_KEY'));
// 依頼が決まったら取引を作る（同じ依頼でもう一度呼んでも同じ取引が返る）
$deal = $market->createDeal(['orderId' => 'A-1', 'payerId' => '42', 'payeeId' => '7', 'amount' => '10000']);
// 画面に渡す短い鍵（30 分）
$token = $market->session((string) $user->id)['token'];
```

## 3. 画面に置く

```html
<script src="https://market.example/sdk/yenrail.js"></script>
<div id="deal"></div>
<script>
  Yenrail.marketPanel('#deal', { endpoint: 'https://market.example', dealId: '<?= $deal["id"] ?>', locale: 'ja',
    token: () => fetch('/escrow-token').then((r) => r.text()) });
</script>
```

初めての人には同意の項目と財布の登録（署名 1 回・お金は動かずガス代もかからない）が出て、そのあとは金額・状態と、その人が今できる操作（同意する・支払う・納品した・検収して支払う・差し戻す・取り戻す など）のボタンが出ます。

## 4. 流れ

1. サイトのサーバーが取引を作る
2. 受け手が条件に同意する（署名）
3. 依頼者が支払う（署名）。残高が足りなければ署名を預かり、財布に届いた時点で金庫に入る（最長 `RESERVE_DAYS` 日）。依頼者はいつでも取り消せ、取り消しはブロックチェーンの上で署名を無効にする（サーバーも含め、誰も使えなくなる）
4. 受け手が納品し、依頼者が検収すると受け手へ届く。確認の期限の 3 日前と 1 日前に `deal.reminder` を送り、両方がサイトに届いたときだけ、期限を過ぎた取引を受け手へ送る
5. 納期までに納品が無ければ、依頼者が全額を取り戻せる

運営（サイト）はもめごとを判定しません。分け方は 2 人の申し出と承諾で決まります。

## 5. 確かめたこと

- `test/marketplace.cjs`: 同意・財布の登録・予約払い・入金・納品・検収・知らせ・断る場合（鍵・他人の取引・署名の違い・版の変更・財布の変更の待ち）
- `scripts/e2e-market-clients.cjs`: 7 言語すべての部品を、手元の鎖の上の本物のサーバーに対して動かした
