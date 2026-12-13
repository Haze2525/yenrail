# Yenrail

日本円のステーブルコイン JPYC で支払いを受け取るための OSS です。物やサービスを売る場所なら、ネットでも店頭でも、ほとんど何にでも付けられます。ページに数行を足すか、プラグインを入れるだけです。

> 本番の Polygon で動きます。試験網の Amoy でも試せます。不具合や改善の提案は [Issue](https://github.com/Haze2525/yenrail/issues) へお願いします。

![レジの画面。お店が金額を打つと QR コードが出て、お客さんがスマホで払うと「受け取りました」に変わる](docs/img/register.gif)

English: [README.en.md](README.en.md)　プログラムを書かない人向け: [docs/WHAT-IS.ja.md](docs/WHAT-IS.ja.md)

## 使う利点

- **手数料は 1 回 5 円**: 1,000 円の買い物でも 10 万円の取引でも同じです。カード決済は売上の数%が引かれます
- **支払いと同時に入金**: お金はその場でお店の財布に入ります。入金日を待つ必要がありません
- **決済会社の審査や制限を受けない**: 決済会社との契約なしで始められます。カード会社が決める取り扱い商品の制限や、売上の保留・入金の止め置きもありません。守るのは法律と JPYC の利用規約です
- **買う人の手間が少ない**: 財布で 1 回承認するだけです。ガス代はかからず、アプリが無くても指紋や顔で払えます
- **お客さんのお金を預からない**: 代金は買う人からお店へ直接動きます。運営がお金を持たないので、預かったお金の管理が要りません
- **後からの一方的な取り消しがない**: カードのチャージバックのように、売った後で代金を取り戻される仕組みがありません
- **無料で、自分のサーバーで動く**: オープンソースです。月額もありません

## 支払いのしくみ

JPYC は 1 JPYC が 1 円として使えるデジタルのお金で、スマホやブラウザの財布に入ります。

買う人がすることは、財布に出る「この金額を、このお店に払う」という確認を承認するだけです。この承認を署名と呼びます。署名を受け取ったお店のサーバーが、支払いを Polygon という公開の台帳に送ります。台帳への送料にあたるガス代は、お店のサーバーが自分で作る「ガス代の財布」から払うので、買う人の財布には JPYC だけあれば足ります。ガス代の財布は補充係（gas station）が補充します。補充の元手は手数料の 5 円なので、お店がガス代のための暗号資産（POL）を買う必要はありません。

代金は買う人の財布からお店の財布へ直接動きます。間でお金を持つ会社がいないため、支払いが台帳に載った時点でお店の残高に入っています。お店のサーバーが持つのはガス代を払うための鍵だけで、その鍵では売上を動かせません。

### 3 つの払い方

**一回払い**

```
買う人の財布 ──署名 1 回──▶ お店の財布
                         └─ 手数料 5 JPYC（同じ取引の中で分かれる）
```

ネットショップと店頭のレジはこの形です。返金はお店の財布から買う人へ送り返します。

**預かり払い（依頼と納品）**

```
依頼する人 ──払う──▶ 契約 ──納品を確認──▶ 受ける人
                      └─ 納期までに納品がない ──▶ 依頼する人に戻る
```

契約は台帳の上で動くプログラムで、決めた条件どおりにしか動きません。運営も途中で中身を変えられません。代金は先に契約に入るので、受ける人は支払いが用意されたことを確かめてから作業を始められます。依頼する人は届いた物を確かめる期間があり、差し戻しと、2 人で決める分け方も使えます。確認の期間が過ぎると受ける人に支払われます。

**定期払い**

```
会員の財布 ──署名 1 回──▶ 毎月、その月の分だけお店へ
```

最初に 1 回署名すると、決めた額を決めた回数まで、期間ごとに 1 回ずつ受け取れます。会員は署名 1 回でいつでも解約できます。払えなかった月は後から請求しません。

## ほかの払い方との違い

| | クレジットカード | 銀行振込 | Yenrail |
|---|---|---|---|
| お店の手数料 | 決済額の 3〜4% 程度 | なし（振込手数料は払う人） | 1 回 5 JPYC |
| お店に入るまで | 数日から数週間 | 確認の手作業が要る | 支払いと同時 |
| 始めるのに要る物 | 決済会社の申し込みと審査 | 銀行口座 | 財布とサーバー |
| 払う人が後から取り消す仕組み | チャージバック | なし | なし |

## 使い方の例

一回払い・預かり払い・定期払いの 3 つを組み合わせれば、たいていの売り方に合わせられます。

- **ネットショップ**: 物の通販、カート、請求書払い、分割払い
- **ダウンロード販売**: 音声素材、イラスト、PDF。WordPress（WooCommerce）と EC-CUBE はプラグインを入れて使えます
- **店頭のレジ**: タブレットで金額を打つと QR コードが出ます。お客さんがスマホのカメラで読んで払うと、画面が「受け取りました」に変わります
- **ココナラやクラウドワークスのような仲介サイト**: 依頼者の代金を預かり払いの契約に入れ、納品の確認で受注者へ渡します。サイトは自分の手数料を足せます
- **月額の会員・ファンクラブ**: 定期払いで毎月受け取ります
- **投げ銭・寄付**: 買う人が額を決めるページがあります
- **ポイントやチャージ**: 先に JPYC で入金してもらい、サイトの中で使ってもらいます
- **イベントやオンライン講座**: チケットや受講料の支払い

そのまま使えるページは 10 種類あります（`templates/`）。

## 動かす

```
git clone https://github.com/Haze2525/yenrail
cd yenrail
npm ci
npm run demo:shop
```

自分の PC の中だけで動く台帳と試験用のトークンで、見本のお店・財布・管理画面・レジが立ち上がります。

| 開く場所 | 中身 |
|---|---|
| http://127.0.0.1:4174/?lang=ja | 見本のお店 |
| http://localhost:4175/?lang=ja | パスキーの財布。アプリなしで、指紋や顔で払えます |
| 起動時に出る `dashboard:` の URL | 管理画面。売上・返金・CSV |
| 起動時に出る `register:` の URL | レジ |

Node 22 以上が要ります。

## サイトに付ける

自分のプロジェクトに入れます。

```
npm install github:Haze2525/yenrail ethers
```

サーバーに 1 行、ページに 1 行です。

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

Node を使っていないサイトは、`npx yenrail serve` で支払いのサーバーを別に立て、HTTP で請求を作ります。PHP・Python・Ruby・Java・Go・C# の部品と、Rails・Laravel・Django の見本があります。10 分で動かす手順は [docs/QUICKSTART.ja.md](docs/QUICKSTART.ja.md) です。

Polygon の本番には、みんなで使う契約がもう置いてあります。JPYC を使うなら、お店が自分で置く必要はありません（試験網の Amoy も同じアドレスです）。

| 契約 | Polygon のアドレス |
|---|---|
| PaySplitter（一回払い・支払いリンク・レジ） | [`0xe49916034ffe87Ad2F38CC651538297A2b91ED78`](https://polygonscan.com/address/0xe49916034ffe87Ad2F38CC651538297A2b91ED78) |
| Subscriptions（定期払い） | [`0xE7202B97A214D82E5579272956fB80966B8E9CEc`](https://polygonscan.com/address/0xE7202B97A214D82E5579272956fB80966B8E9CEc) |

どちらも持ち主がおらず、置いた後は誰も中身を変えられません。預かり払いの契約は、仲介サイトごとに置きます（`scripts/deploy.cjs`）。

お店の裏側の機能もそろっています。返金、インボイス制度の項目が入った領収書、API と Webhook、管理画面、SQLite と PostgreSQL、2 台での待機と引き継ぎ。受け取りを注文ごとに別のアドレスにすると、買った人が台帳を調べても、ほかの人の購入は見えません（[docs/PRIVACY.md](docs/PRIVACY.md)）。

![お店の管理画面。残高、売上のグラフ、支払いの件数、顧客の数](docs/img/dashboard.png)

## 自分のサーバーで決済が動くかを確かめる

試験網で動かしている自分の支払いサーバーに対して、本物の支払いを 1 回通し、各段階の合否を出します。

```
npx -y -p ethers -p github:Haze2525/yenrail yenrail check \
  --api https://staging.example.com/pay --key-file api-key.txt --buyer-key-file buyer-key.txt \
  --phrase phrase.txt
```

確かめる項目は次のとおりです。

- サーバーの応答・台帳の読み取り・ガス代の残高・保存先
- 請求の作成と、同じ注文を 2 回送った時に 1 件になるか
- 買う人の署名 1 回で支払いが済むか
- お店に代金、手数料の宛先に手数料が届き、買う人のガス代が 0 か
- 領収書が出るか
- 自分のサイトに Webhook が届くか
- 帳簿とチェーンが合っているか
- 返金が届くか（`--phrase` を渡した時）

止まった所では、理由を 1 行で出します。試験用の買い手の財布には、[JPYC の配布所](https://faucet.jpyc.co.jp/)で受け取った試験用 JPYC を入れておきます。本番の網のサーバーには動きません。

コードを変えるたびに CI で確かめるなら、GitHub Actions に次の 1 ステップを足します。`--json` を付けると結果を JSON で出します。

```yaml
- name: 決済の確かめ（Polygon Amoy）
  run: |
    printf '%s' "$API_KEY" > api-key.txt
    printf '%s' "$BUYER_KEY" > buyer-key.txt
    npx -y -p ethers -p github:Haze2525/yenrail yenrail check --api https://staging.example.com/pay --key-file api-key.txt --buyer-key-file buyer-key.txt
  env:
    API_KEY: ${{ secrets.YENRAIL_API_KEY }}
    BUYER_KEY: ${{ secrets.YENRAIL_TEST_BUYER_KEY }}
```

## 手数料

- 支払い 1 回につき 5 JPYC（Polygon の本番だけ）。ガス代の補充もここから出ます。一回払い・預かり払い・定期払い（1 回の引き落としごと）・支払いリンクとレジのどれも同じです。お店や受ける人の受け取りから引かれ、買う人の支払いは増えません
- 手数料は返金されません。返金や取り消しで代金が戻る時も同じです
- 月額はありません

## 試験網での記録

Polygon Amoy で、公式の試験用 JPYC を使って通しました。

- 一回払い（支払い・領収書・返金）: [reports/run-testnet-shop.md](reports/run-testnet-shop.md)
- 預かり払い（納品・差し戻し・検収・返金・分け方）: [reports/run-testnet.md](reports/run-testnet.md)
- 定期払い（満了・解約）: [reports/run-testnet-subs.md](reports/run-testnet-subs.md)

テストのやり方は [docs/GUIDE.md](docs/GUIDE.md)、読み直しの記録は [docs/REVIEW-2026-12.md](docs/REVIEW-2026-12.md) です。お金が失われる穴を見つけた時は、[SECURITY.md](SECURITY.md) の手順で非公開で知らせてください。

## 文書

| 知りたいこと | 文書 |
|---|---|
| 全部の説明 | [docs/README.ja.md](docs/README.ja.md)・[docs/GUIDE.md](docs/GUIDE.md)（英語） |
| サイト同士の取引に組み込む | [docs/MARKETPLACE.ja.md](docs/MARKETPLACE.ja.md) |
| 会社で使う | [docs/FOR-COMPANIES.ja.md](docs/FOR-COMPANIES.ja.md) |
| API | [docs/API.md](docs/API.md)・[docs/openapi.json](docs/openapi.json) |
| 契約の決まり | [docs/SPEC.md](docs/SPEC.md)・[docs/THREAT_MODEL.md](docs/THREAT_MODEL.md) |
| 円と JPYC の行き来 | [docs/YEN.ja.md](docs/YEN.ja.md) |
| 法律と税 | [docs/LEGAL.ja.md](docs/LEGAL.ja.md)・[docs/ACCOUNTING.ja.md](docs/ACCOUNTING.ja.md) |
| 運用 | [docs/OPERATIONS.md](docs/OPERATIONS.md)・[docs/KEY_LEAK.md](docs/KEY_LEAK.md) |
| 開発に加わる | [CONTRIBUTING.md](CONTRIBUTING.md) |

## 名前について

Yenrail は独立した OSS で、JPYC 株式会社ほか、ここに出てくるどの会社とも関係はありません。JPYC は JPYC 株式会社の商標、QR コードは株式会社デンソーウェーブの登録商標です。

## ライセンス

Apache-2.0（[LICENSE](LICENSE)）
