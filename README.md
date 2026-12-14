# Yenrail

日本円建てのステーブルコインJPYCで、支払いを受け付けるためのOSSです。ECサイト、店頭のレジ、仲介サイト、月額課金など、ほとんどの販売形態に組み込めます。ページにスクリプトを数行追加するか、プラグインをインストールするだけで使えます。

> Polygonメインネットで動作します。テストネット（Amoy）でも試せます。不具合の報告や改善の提案は[Issue](https://github.com/Haze2525/yenrail/issues)にお願いします。

![POSレジの画面。ショップが金額を入力するとQRコードが表示され、購入者がスマートフォンで支払うと「受け取りました」に変わる](docs/img/register.gif)

English: [README.en.md](README.en.md)　開発者以外の方向けの説明: [docs/WHAT-IS.ja.md](docs/WHAT-IS.ja.md)

## 特長

- **手数料は1回5円**: 1,000円の支払いでも10万円の支払いでも同額です。クレジットカード決済のように、売上の数%を差し引かれることはありません
- **支払いと同時に入金**: 代金は支払いの時点でショップのウォレットに入ります。入金日を待つ必要はありません
- **決済代行会社の審査が不要**: 決済代行会社と契約せずに始められます。カード会社による取扱商品の制限や、売上の保留もありません。守るべきルールは、法令とJPYCの利用規約です
- **購入者の操作は署名1回**: 購入者はウォレットで1回署名するだけです。ガス代はかかりません。ウォレットアプリがなくても、パスキー（指紋や顔認証）で支払えます
- **運営者が代金を預からない**: 代金は購入者からショップへ直接送金されます。運営者が資金を保管しないため、預かり金の管理は不要です
- **チャージバックがない**: クレジットカードのように、販売後に代金を一方的に取り消される仕組みはありません
- **無料で、自分のサーバーで動く**: オープンソースで、月額料金もかかりません

## 仕組み

JPYCは、1JPYCを1円として使えるステーブルコインです。スマートフォンやブラウザのウォレットで管理します。

購入者は、ウォレットに表示される支払先と金額を確認して署名します。ショップのサーバーは、その署名を使ってPolygonにトランザクションを送信します。ガス代は、ショップのサーバーが管理するガス代専用のウォレットから支払います。そのため、購入者のウォレットにはJPYCだけがあれば支払えます。

ガス代専用のウォレットには、補充サーバー（gas station）がPOLを補充します。補充の費用は手数料の5円から出るため、ショップがガス代のためにPOLを購入する必要はありません。

代金は、購入者のウォレットからショップのウォレットへ直接送金されます。間で資金を保管する事業者がいないため、トランザクションがブロックに取り込まれた時点で、ショップの残高に反映されます。ショップのサーバーが持つ秘密鍵はガス代の支払い用だけで、この鍵では売上を動かせません。

### 3つの支払い方法

**一回払い**

```
購入者のウォレット ──署名──▶ ショップのウォレット
                           └─ 手数料5JPYC（同じトランザクションで分配）
```

ECサイトと店頭のPOSレジは、この方法を使います。返金は、ショップのウォレットから購入者へ送金して行います。

**エスクロー払い（依頼と納品）**

```
依頼者 ──支払い──▶ コントラクト ──検収──▶ 受注者
                    └─ 納期までに納品がない場合 ──▶ 依頼者に返金
```

代金は、ブロックチェーン上のコントラクトが保管します。コントラクトは決められた条件どおりにしか動かず、運営者も後から処理を変更できません。代金が先にコントラクトに入るため、受注者は支払いが用意されたことを確認してから作業を始められます。依頼者には検収の期間があり、差し戻しや、両者の合意による分配もできます。検収期間が過ぎると、受注者に支払われます。

**定期払い**

```
会員のウォレット ──署名──▶ 毎月、その月の金額をショップへ
```

最初に1回署名すると、決めた金額を、決めた回数まで、期間ごとに受け取れます。会員は署名1回でいつでも解約できます。残高不足で支払えなかった月の分を、後から請求することはありません。

## ほかの決済方法との比較

| | クレジットカード | 銀行振込 | Yenrail |
|---|---|---|---|
| ショップの手数料 | 決済額の3〜4%程度 | なし（振込手数料は購入者が負担） | 1回5JPYC |
| 入金までの期間 | 数日から数週間 | 入金確認の作業が必要 | 支払いと同時 |
| 導入に必要なもの | 決済代行会社への申し込みと審査 | 銀行口座 | ウォレットとサーバー |
| チャージバック | あり | なし | なし |

## 利用例

一回払い、エスクロー払い、定期払いの3つを組み合わせると、ほとんどの販売形態に対応できます。

- **ECサイト**: 物販、カート、請求書払い、分割払い
- **ダウンロード販売**: 音声素材、イラスト、PDFなど。WordPress（WooCommerce）とEC-CUBEは、プラグインで導入できます
- **店頭のPOSレジ**: タブレットで金額を入力するとQRコードが表示されます。購入者がスマートフォンで読み取って支払うと、画面が「受け取りました」に変わります
- **仲介サイト（ココナラやクラウドワークスのような形態）**: 依頼者の代金をエスクローのコントラクトに入れ、検収後に受注者へ支払います。サイト独自の手数料も設定できます
- **月額会員・ファンクラブ**: 定期払いで毎月受け取ります
- **投げ銭・寄付**: 購入者が金額を決められるページがあります
- **ポイント・チャージ**: 先にJPYCで入金してもらい、サイト内で使ってもらいます
- **イベント・オンライン講座**: チケットや受講料の支払い

すぐに使えるページのテンプレートが10種類あります（`templates/`）。

## ローカルで動かす

```
git clone https://github.com/Haze2525/yenrail
cd yenrail
npm ci
npm run demo:shop
```

ローカルのブロックチェーンとテスト用のトークンで、デモのショップ、ウォレット、管理画面、POSレジが起動します。

| URL | 内容 |
|---|---|
| http://127.0.0.1:4174/?lang=ja | デモのショップ |
| http://localhost:4175/?lang=ja | パスキーのウォレット。アプリなしで、指紋や顔認証で支払えます |
| 起動時に表示される`dashboard:`のURL | 管理画面（売上、返金、CSV出力） |
| 起動時に表示される`register:`のURL | POSレジ |

Node.js 22以上が必要です。

## サイトに組み込む

プロジェクトにインストールします。

```
npm install github:Haze2525/yenrail ethers
```

サーバー側とページ側に、それぞれ数行を追加します。

```js
const { createCheckout } = require('yenrail/checkout');
const checkout = createCheckout({ payee: SHOP_WALLET, rpcUrl, gasWallet, splitter: SPLITTER, onPaid: (inv) => ship(inv.orderId) });
app.use('/pay', checkout.handler);
const invoice = await checkout.createInvoice({ amount: '1200', orderId });
```

```html
<div id="pay"></div>
<script src="yenrail.js"></script>
<script>Yenrail.checkoutButton('#pay', { endpoint: '/pay', invoice: INVOICE_ID, onPaid })</script>
```

Node.js以外で作られたサイトでは、`npx yenrail serve`で決済サーバーを別に起動し、HTTPで請求を作成します。PHP、Python、Ruby、Java、Go、C#のクライアントと、Rails、Laravel、Djangoの実装例があります。10分で動かす手順は[docs/QUICKSTART.ja.md](docs/QUICKSTART.ja.md)にあります。

Polygonメインネットには、共通で使えるコントラクトをデプロイ済みです。JPYCを使う場合、ショップが自分でコントラクトをデプロイする必要はありません（テストネットのAmoyも同じアドレスです）。

| コントラクト | Polygonのアドレス |
|---|---|
| PaySplitter（一回払い、支払いリンク、POSレジ） | [`0xe49916034ffe87Ad2F38CC651538297A2b91ED78`](https://polygonscan.com/address/0xe49916034ffe87Ad2F38CC651538297A2b91ED78) |
| Subscriptions（定期払い） | [`0xE7202B97A214D82E5579272956fB80966B8E9CEc`](https://polygonscan.com/address/0xE7202B97A214D82E5579272956fB80966B8E9CEc) |

どちらのコントラクトにも所有者がおらず、デプロイ後は誰も変更できません。エスクロー払いのコントラクトは、仲介サイトごとにデプロイします（`scripts/deploy.cjs`）。

ショップの運営に必要な機能もそろっています。

- 返金
- 適格請求書（インボイス制度）の記載項目を含む領収書
- APIとWebhook
- 管理画面
- SQLiteとPostgreSQL
- 2台構成での待機と切り替え

注文ごとに受取アドレスを分けると、購入者がブロックチェーンを調べても、ほかの人の購入履歴は見えません（[docs/PRIVACY.md](docs/PRIVACY.md)）。

![ショップの管理画面。残高、売上のグラフ、支払い件数、顧客数](docs/img/dashboard.png)

## 自分の決済サーバーの動作を確認する

テストネットで動かしている自分の決済サーバーに対して、実際の支払いを1回行い、各段階の結果を表示します。

```
npx -y -p ethers -p github:Haze2525/yenrail yenrail check \
  --api https://staging.example.com/pay --key-file api-key.txt --buyer-key-file buyer-key.txt \
  --phrase phrase.txt
```

確認する項目は次のとおりです。

- サーバーの応答、RPCノードの読み取り、ガス代の残高、データの保存先
- 請求の作成と、同じ注文を2回送ったときに1件になること
- 購入者の署名1回で支払いが完了すること
- ショップに代金、手数料の受取アドレスに手数料が届き、購入者のガス代が0であること
- 領収書が発行されること
- 自分のサイトにWebhookが届くこと
- 決済サーバーの記録とブロックチェーンの内容が一致すること
- 返金が届くこと（`--phrase`を指定した場合）

失敗した項目では、理由を1行で表示します。テスト用の購入者のウォレットには、[JPYCのFaucet](https://faucet.jpyc.co.jp/)で受け取ったテスト用JPYCを入れておきます。メインネットのサーバーには使えません。

コードを変更するたびにCIで確認する場合は、GitHub Actionsに次のステップを追加します。`--json`を指定すると、結果をJSONで出力します。

```yaml
- name: 決済の動作確認（Polygon Amoy）
  run: |
    printf '%s' "$API_KEY" > api-key.txt
    printf '%s' "$BUYER_KEY" > buyer-key.txt
    npx -y -p ethers -p github:Haze2525/yenrail yenrail check --api https://staging.example.com/pay --key-file api-key.txt --buyer-key-file buyer-key.txt
  env:
    API_KEY: ${{ secrets.YENRAIL_API_KEY }}
    BUYER_KEY: ${{ secrets.YENRAIL_TEST_BUYER_KEY }}
```

## 手数料

- 支払い1回につき5JPYCです（Polygonメインネットのみ）。ガス代の補充もここから支払います。一回払い、エスクロー払い、定期払い（1回の引き落としごと）、支払いリンク、POSレジのいずれも同額です。ショップや受注者の受取額から差し引かれ、購入者の支払額は増えません
- 手数料は返金されません。返金や取り消しで代金を戻す場合も同じです
- 月額料金はありません

## テストネットでの実行記録

Polygon Amoyで、公式のテスト用JPYCを使って実行しました。

- 一回払い（支払い、領収書、返金）: [reports/run-testnet-shop.md](reports/run-testnet-shop.md)
- エスクロー払い（納品、差し戻し、検収、返金、分配）: [reports/run-testnet.md](reports/run-testnet.md)
- 定期払い（満了、解約）: [reports/run-testnet-subs.md](reports/run-testnet-subs.md)

テストの方法は[docs/GUIDE.md](docs/GUIDE.md)、コードレビューの記録は[docs/REVIEW-2026-12.md](docs/REVIEW-2026-12.md)にあります。資金を失う可能性のある脆弱性を見つけた場合は、[SECURITY.md](SECURITY.md)の手順で非公開で報告してください。

## ドキュメント

| 内容 | ドキュメント |
|---|---|
| 全体の説明 | [docs/README.ja.md](docs/README.ja.md)、[docs/GUIDE.md](docs/GUIDE.md)（英語） |
| 仲介サイトへの組み込み | [docs/MARKETPLACE.ja.md](docs/MARKETPLACE.ja.md) |
| 企業での利用 | [docs/FOR-COMPANIES.ja.md](docs/FOR-COMPANIES.ja.md) |
| API | [docs/API.md](docs/API.md)、[docs/openapi.json](docs/openapi.json) |
| コントラクトの仕様 | [docs/SPEC.md](docs/SPEC.md)、[docs/THREAT_MODEL.md](docs/THREAT_MODEL.md) |
| 円とJPYCの交換 | [docs/YEN.ja.md](docs/YEN.ja.md) |
| 法令と税務 | [docs/LEGAL.ja.md](docs/LEGAL.ja.md)、[docs/ACCOUNTING.ja.md](docs/ACCOUNTING.ja.md) |
| 運用 | [docs/OPERATIONS.md](docs/OPERATIONS.md)、[docs/KEY_LEAK.md](docs/KEY_LEAK.md) |
| 開発への参加 | [CONTRIBUTING.md](CONTRIBUTING.md) |

## 名称について

Yenrailは独立したOSSです。JPYC株式会社をはじめ、このページに記載したどの企業とも関係はありません。JPYCはJPYC株式会社の商標、QRコードは株式会社デンソーウェーブの登録商標です。

## ライセンス

Apache-2.0（[LICENSE](LICENSE)）
