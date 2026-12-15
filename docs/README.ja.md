# Yenrail — 預かり払いの契約と、組み込み用の SDK

サイトがお金を預からない預かり払い。受注者が条件に同意（署名）し、依頼者が払い（署名）、受注者が納品を宣言し、依頼者の納品確認か期間の経過で受注者へ出る。
管理者・更新・停止・仲裁者は無い。当事者は署名するだけで、チェーンに送るのは「届ける係」（中身は変えられない）。

- 会社で使うか決める人へ: [FOR-COMPANIES.ja.md](FOR-COMPANIES.ja.md)
- 契約の決まり（監査の人向け）: [SPEC.md](SPEC.md)・脅威モデル: [THREAT_MODEL.md](THREAT_MODEL.md)
- 本番の運用（鍵・警報・不具合の時・帳簿）: [OPERATIONS.md](OPERATIONS.md)
- 10 分で動かす（どの言語のお店でも）: [QUICKSTART.ja.md](QUICKSTART.ja.md)
- 円で値付けして、何の通貨でも払える支払い（JPYC にも頼り切らない）: [ANY-COIN.ja.md](ANY-COIN.ja.md)
- 法律の問いの一覧: [LEGAL.md](LEGAL.md)・日本の法務の整理（事実と見立てを分けた物）: [LEGAL.ja.md](LEGAL.ja.md)
- 経理（仕訳・消費税・インボイス制度の領収書・電子帳簿保存法）: [ACCOUNTING.ja.md](ACCOUNTING.ja.md)
- セキュリティチェックシートへの答え: [SECURITY-CHECKSHEET.ja.md](SECURITY-CHECKSHEET.ja.md)
- API の仕様書（OpenAPI）: [openapi.json](openapi.json)・説明は [API.md](API.md)

**本物のお金・テスト網には出していない。** 動かしたのは、手元の鎖と、Polygon の今の状態を手元に写した鎖（本物の JPYC の契約のコードをそのまま使うが、送金は外へ出ない）だけ。**外の監査は受けていない。**

## お店で売る: 2 行・1 回 5 円

買う人はウォレットで 1 回署名して、値段のとおりに払うだけ。間で預かる人はいない。お店のサーバーにガス用のウォレットを置けば、買う人はガス代も払わない。業種も、法人か個人かも問わない。申し込みも審査も無い（間に立つ人がいないので、申し込む先が無い）。

**手数料は 1 回 5 JPYC（Polygon）。** いくらの支払いでも同じで、お店が受け取る額から引く。割合ではなく、月額も無い。お店のガス代の補充（補充サーバーがここから出す）と、このプロジェクトを続けるための 5 円。

```js
// サーバー（Node）。通貨を指定しなければ Polygon の JPYC
const { createCheckout } = require('yenrail/checkout');
const checkout = createCheckout({ payee: お店のウォレット, rpcUrl, gasWallet, splitter, onPaid: (inv) => 発送する(inv.orderId) });
app.use('/pay', checkout.handler);                                           // 1 行目
const invoice = await checkout.createInvoice({ amount: '1200', orderId });   // お会計の時
```

```html
<div id="pay"></div>
<script src="yenrail.js"></script>
<script>Yenrail.checkoutButton('#pay', { endpoint: '/pay', invoice: 請求の番号, wallet: 財布の URL, onPaid })</script>  <!-- 2 行目 -->
```

- 手数料を 2 回目の署名なしで取る仕組み: `splitter`（配置済みの `PaySplitter`。持ち主がいなくて何も持たない契約）を設定すると、買う人の 1 つの署名は splitter 宛てになり、同じ取引の中で手数料（既定 5 JPYC）が受け取り先へ、残りがお店へ届く。手数料は支払いを止めない（通貨が手数料の送金を拒んだら、お店が全額を受け取る）。`splitter` が無ければ、通貨そのものの送金でお店へ直接届き、手数料は取らない。受け取り先のアドレスは `server/checkout.cjs` の `PROJECT_FEE`。プロジェクトの手数料は Polygon でだけ取り、試験網では取らない
- **先に署名、お金は後から。** ウォレットはあるが JPYC をまだ持っていない人も、お会計を済ませられる。署名だけ先に受け取り、その人のウォレットに JPYC が届いた時に、サーバーが自動で支払いを実行する（`reserve`・`settle`・`watch`。ガス用のウォレットが要る）。買う人はページに戻らなくていい。署名は、このお店にこの額を払うことにしか使えず、請求の期限で切れ、買う人が取り消せる。誰も立て替えない。JPYC が届くまで、お店が持っているのは約束で、入金ではない。`onPaid` は入金の時、`onReserved` は署名の時に呼ばれる。署名の時点で商品を渡すのは掛け売りで、払われない危険はお店が負う
- 支払いは全部チェーンに残る（請求の番号のハッシュ・払った人・お店・額・手数料）。お店はいつでも帳簿を作り直せて、誰も書き換えられない。裏返すと、お店のウォレットのアドレスを知っている人は、いつ・いくら入ったかを読める。名前・メール・注文の中身はチェーンに書かない
- **アプリが無くても、パスキーが財布になる。** ボタンに `wallet: 財布の URL` を足すと、MetaMask などのアプリを持っていない人も、指紋・顔・PIN で支払える。財布（`wallet/`・静的なページ）は自分の生まれ（origin）で動き、ポップアップで開く。鍵はパスキーの PRF の出力から作るので、どこにも保存しない。同じパスキーが同期された端末なら、どれでも同じ財布が開く。お店のページは鍵に触れない。署名の前に、財布は「どのサイトが」「誰に・いくら・手数料いくら」を見せ、それが署名の中身（nonce）と一致するかを確かめる。宛先を偽るページは断る。財布は専用のホスト名に置く（パスキーはホスト名に結びつくので、同じホスト名にほかのページを置かない）
- 同じ財布は単体で、サイトなしの受け取りと、お金の受け渡しにも使える:
  - **受け取りリンク**: 金額とメモを決めるとリンクができる。開いた人がパスキーで支払う。お店もサーバーも要らない
  - **リンクで渡す**: JPYC をリンクにして LINE やメールで送る。開いた人は 1 分かからず財布を作って受け取れる。受け取られる前なら取り戻せる。リンクの `#` の後ろに鍵が入っていて、ブラウザはこの部分をサーバーに送らない。リンクを持つ人が受け取れる（現金を手渡すのと同じ）
  - **送金・履歴・CSV**: アドレスへ送る。支払いごとに相手と手数料が見える。1 年分を CSV で保存して帳簿に
  - **署名済みで支払い待ち**: お店に先に署名した分を一覧にし、あといくら届けば全部払われるかを出す。1 件ずつ取り消せる
- これらは**公開の中継**（`server/pay-relay.cjs`）を通る。署名済みの `PaySplitter` の支払いを送ってガス代を払い、支払いごとに 1 JPYC を受け取る。手数料が自分のアドレスに入る支払いしか送らないので、いたずらの送信は送った側の負担になる。誰の通貨も預からない。誰でも立てられ、財布はその置き場所が指定した中継を使う
- **売る人の API と、その上に作った管理画面。** `apiKey` を足すと、同じ handler が `/pay/v1` にお店の API を、`/pay/dashboard` に管理画面を出す。API で読めるのは、すべての支払い（支払い済み・署名済みで入金待ち・未払い・期限切れ）の絞り込み・ページ送り・CSV、好きな期間の合計（時間・日・週・月ごと、売る人の時間帯で区切る。初めての顧客の数も）、顧客、支払いリンク。Node 以外のサーバーからの請求の作成と、署名つきの Webhook（`payment.paid`・`payment.reserved`。どこで払われた分も届く）もある。読むだけの鍵（`readKey`）も作れる。管理画面はこの API だけを使うテンプレートで、残高・前の期間との比較・グラフ・支払いの流れ・顧客・支払いリンク・コピーして使える例の載った API のページがある。そのまま使っても、直しても、同じ呼び出しで自分の画面・表計算・チャットへの通知を作ってもよい。支払い済みの分はチェーンから読むので、データベースを失っても売上は消えない。説明は [API.md](API.md)
- **自分のサーバーなしで使う: ホスト型。** `server/hosted.cjs` は、これを多くのお店のために 1 台で動かす。パスキーでログインし（パスワードもメールも要らない）、お店ごとに財布・鍵・Webhook・管理画面を持つ。買う人のお金は、これまでと同じくお店の財布に直接届く。個人は無料。組織はメンバーと役割（オーナー・管理者・閲覧のみ）・招待リンク・操作の記録を持ち、1 人 30 日ごとに JPYC で払う（日割り）。払い先は同じ仕組みの中の運営の財布。払わなくなっても、止まるのはチームのログインだけで、お店の支払い・鍵・Webhook は動き続け、最初のオーナーはログインして払える。`npm run demo:shop` の後に http://localhost:4176/?lang=ja で試せる。説明は [HOSTED.md](HOSTED.md)。席の値段は仮の数字
- 宛先・額・請求ごとの番号（nonce）はサーバーが決める。それ以外への署名はチェーンの上で通らない。1 つの署名や 1 つの取引で 2 つの請求は払えない
- 「支払い済み」にするのは、サーバーがチェーンの取引（呼び出しの中身と通貨の Transfer の記録）を読んだ後だけ
- ウォレットや JPYC を持っていない人には、手順と手に入れ方のリンクと請求の期限を出す。請求は 1 日待つ（変えられる）
- 試す: `npm run demo:shop` → http://127.0.0.1:4174/?lang=ja （JPYC を持っていない人の画面は `&empty=1`、ウォレットアプリが無い人は `&app=0`）。パスキーの財布は http://localhost:4175（別の生まれ）。手元の鎖とテスト用の通貨だけで動く

## 会社のシステムに入れる時に要る物

- **Node でないシステムから使う:** `npx yenrail serve`（設定は `.env.example`・コンテナは `Dockerfile`）。自社のサーバーは HTTP で請求を作り（`POST /pay/v1/invoices`）、ページには `<script src="https://pay.example/sdk/yenrail.js">` と支払いボタンを置く。お店のページのオリジンは `PAY_ORIGINS` に書く。
- **返金:** `POST /v1/refunds` が、元の支払い人あて・支払った額までの下書きを作る。お店の財布が署名して `/submit` に渡すと、ガス代の財布が届ける。注文ごとのアドレスを使っている時は、手元で `npx yenrail refund --payment <ID> --phrase phrase.txt`。サーバーの鍵では返金を送れない。
- **同じ依頼を 2 回実行しない:** POST に `Idempotency-Key` を付ける。
- **通知:** Webhook は相手が受け取るまで保存先に残り、再起動をまたいで再送する。`GET /v1/events` で読み直せる。
- **保存先:** SQLite（1 台・既定）か PostgreSQL（2 台以上・1 台が待機して引き継ぐ）。
- **監視:** `/healthz`・`/readyz`・`GET /v1/health`・`GET /v1/metrics`。保存先とチェーンの食い違い（`shop.problem`）とガス代の不足（`shop.gas_low`）は通知で届く。
- **領収書:** `issuer`（名称と登録番号）と請求の `taxRate` か `items` を渡すと、適格簡易請求書の項目が入った領収書のページが出る。
- **支払いリンク用の中継は自分の店あてだけに:** `createPayRelay({ payees: checkout.ownsAddress })`。第三者どうしの送金を料金つきで届ける形は、日本ではいちばん重い論点になる（[LEGAL.ja.md](LEGAL.ja.md)）。

## 購入の履歴を他の客に見せない

固定の 1 つの受け取りアドレスだと、客は自分が払ったアドレスを鎖の閲覧サイトで開くだけで、お店のほかの売上（誰がいつ幾ら払ったか）を全部読めます。`payee` の代わりに `payeeKey`（お店の xpub。`scripts/receiving-key.cjs` で出す）を渡すと、注文・支払いリンク・定期払いごとに別のアドレスで受け取ります。客に見えるのは自分の支払いだけです。お店の管理画面・API・Webhook は全部の売上を見ます。サーバーが持つのは xpub だけで、お金は動かせません。

お金を 1 か所に集める時は `scripts/sweep.cjs` を使います。まとめて動かすとアドレス同士がまた結び付くので、集めるのは月に 1 回などまれにして、受け取りに使わない・公開しないアドレスへ送ります。他のお店のお金と混ぜたり、出どころを隠したりはしません。詳しくは [PRIVACY.md](PRIVACY.md)。

## テンプレート

`npm run templates` で全部が手元の鎖の上で開きます（http://127.0.0.1:4180）。どれも `templates/` のページ 1 枚とサーバーのファイル 1 本です。

**テンプレートから動くお店まで 4 つのコマンド:**

```
node scripts/init.cjs cart ../my-shop      # ほかに one-time・tip・invoice・credits・download・subscription・installments
cd ../my-shop && npm install
cp .env.example .env                        # RPC_URL・GAS_WALLET_KEY・PAYEE_XPUB・FEE_RECIPIENT・契約のアドレス（先に Amoy の試験網で）
npm start
```

できるフォルダには、テンプレートのサーバーとページ、両方を出す `app.cjs`、名前だけの `.env.example`、`.env` を git に入れない `.gitignore` が入ります。`server/chain.cjs` がその値から設定を作り、公開の値だけを置く所に復元フレーズや秘密鍵が入っていたら止めます。鍵が漏れた時に何をされうるか・どうするかは [KEY_LEAK.md](KEY_LEAK.md)。

- **カート**（`templates/cart/`）: 複数の商品と数量を 1 回の支払いで。値段はサーバーが付けます。
- **好きな額**（`templates/tip/`）: 投げ銭・寄付。上限と下限の中で。名前や伝言は残しません。
- **請求書**（`templates/invoice/`）: 額と期日を決めてリンクで送り、相手はどの財布からでも払えます。
- **分割払い**（`templates/installments/`）: 1 つの値段を毎月の同じ額に分けて、定期払いの契約で。払えなかった回は印を付けるだけで、後から引き落としません。お金を貸してはいません。
- **チャージ**（`templates/credits/`）: パックを買って、アプリの中で使います。同じ支払いの知らせが 2 回来ても 1 回だけ足します。
- **有料ダウンロード**（`templates/download/`）: チェーンで支払いを確かめた購入にだけ、24 時間ファイルを出します。

- **都度払い**（`templates/one-time/`）: 商品と投げ銭。上の 2 行の支払い。
- **定期払い**（`templates/subscription/`）: `contracts/Subscriptions.sol` と `server/subscriptions.cjs`。客は 1 度だけ署名します（この契約に使える上限と、1 回の額・間隔・回数・お店のアドレスを書いた申し込み）。ガス代はかかりません。1 回目はその場で払われ、以後は各回の期間（既定 3 日）の中で 1 度だけ、署名したアドレスにだけ引き落とせます。期間に払えなかった回は飛ばし、後から引き落としません。客は署名 1 つで解約でき、お店はガス用の財布（解約だけできる係）で解約します。契約に持ち主はおらず、お金を預かりません。パスキーの財布は、知っている定期払いの契約にだけ上限の署名をし、署名の前に中身を全部見せます。
- **エスクロー**（`templates/escrow/`）: 受注制作。お金は検収まで契約の中で待ちます。

定期払いには EIP-2612 の permit が要ります。本番の JPYC の契約にはあり、都度払い・定期払い・集めるスクリプトは、Polygon の写し（フォーク）の上で本物の JPYC の契約を相手に通っています（`FORK_URL=<Polygon の RPC> npx hardhat test test/fork-jpyc.cjs`・reports/jpyc-live-check.md）。監査はまだです。

## 動かす

```
npm install
npx hardhat test                                   # 契約・署名の道・SDK・でたらめな操作の試験
npx hardhat run scripts/run-all.cjs                # 20 の取引の型を通しで回す → reports/run-local.md
FORK_URL=https://polygon.drpc.org npx hardhat run scripts/run-all.cjs   # 本物の JPYC の写しの上で → reports/run-fork.md
FUZZ_SEED=7 FUZZ_RUNS=60 FUZZ_STEPS=100 npx hardhat test test/fuzz.cjs  # 種を変えて大きく
node scripts/mutation-test.cjs                     # 契約にわざと穴を開けて、テストが見つけるか → reports/mutation.txt
node scripts/demo-server.cjs                       # http://localhost:4173 （サンプルのサイト・追跡と帳尻つき）
HOST=0.0.0.0 node scripts/demo-server.cjs          # 同じ Wi-Fi のスマホから /sign-test を開く（財布の署名の試し・お金は動かない）
node scripts/testnet.cjs keys|check|run            # 本物のテスト網（Polygon Amoy）に置いて通す。鍵は .env.testnet（git に入らない）
```

`mutation-test.cjs` は契約のファイルを書き換えて戻す。途中で止めても、次に動かした時に写し（`.orig`）から戻る。全部で 20 分ほどかかるので、`MUT_FROM` `MUT_TO` で分けて回せる。

## 中身

| 物 | 場所 |
|---|---|
| 契約 | `contracts/ServiceEscrow.sol` |
| テスト用の通貨（本物の JPYC と同じ形の署名・凍結・停止） | `contracts/test/MockToken.sol` |
| SDK（依存なしの 1 ファイル・ブラウザと Node） | `sdk/yenrail.js` |
| テスト | `test/escrow.cjs`（自分で送る道・1 秒の境目）・`test/signatures.cjs`（改ざん・使い回し・横取り・なりすまし）・`test/sdk.cjs`・`test/fuzz.cjs` |
| 通しの確認・穴あけの確かめ・デモ | `scripts/run-all.cjs`・`scripts/mutation-test.cjs`・`scripts/demo-server.cjs` + `demo/index.html` |
| 届ける係（リレー）と見張り | `server/relay.cjs`・`server/watcher.cjs`（テストは `test/server.cjs`） |
| テスト網での通し・財布の署名の試し | `scripts/testnet.cjs`・`demo/sign-test.html` |
| 確かめた結果の記録 | `reports/` |

## サイトに組み込む

```html
<script src="yenrail.js"></script>
<script>
  // relay = 署名を届ける係（サーバーの入口）。無ければ、利用者が自分のガス代で送る
  const pay = Yenrail({ contract, token, chainId, fromBlock, relay: (tx) => fetch('/relay', { method: 'POST', body: JSON.stringify(tx) }).then((r) => r.json()) });

  // 声優の画面: 依頼を受ける時に、条件に同意する（署名 1 回）
  const offer = await pay.signOffer({ payer, terms: { orderId, payee, amount: '10000', fee: '500', feeRecipient,
    deliverInDays: 14, reviewDays: 14, revisionDays: 7, rejects: 2 } });

  // 依頼者の画面: 払う（署名 1 回・許可の操作なし・ガス代なし）。残高が無い時は { reserve: true } で予約払い
  pay.payButton('#pay', offer, { onSuccess: ({ dealId }) => { /* サーバーへ知らせる */ } });

  // 両方の画面: 取引の状態と、その人ができる操作
  pay.mount('#deal', { dealId, deliveryHash: async () => Yenrail.hashBytes(fileBytes) });
</script>
```

```js
// サーバー（Node）
const pay = Yenrail({ contract, token, chainId, fromBlock, rpcUrl });
const { ok, problems } = await pay.verify({ dealId, orderId, payee, amount, fee, feeRecipient }); // 画面の言う番号を信じない
const timeline = await pay.trace(dealId);   // いつ・誰が（本人）・誰が届けたか・お金がどこへ
const books = await pay.reconcile();        // 契約の残高 = 開いている取引 + まだ送り出していない手数料 か
const news = await pay.events({ fromBlock }); // 出来事を古い順に（txHash + logIndex で見分ける）
```

操作: `accept` `cancel` `deliver(id, hash)` `release` `reject` `dispute` `extend(id, 新しい期限)` `reclaim` `refund` `proposeSplit(id, 額)` `acceptSplit(id, 額)`・誰でも: `releaseAfterReview(id)` `pushFees(受取人)`・予約払い: `checkout(offer, { reserve: true })` → `submitPayment(payment)` / `cancelPayment(payment)`。
失敗は送る前に `EscrowError`（`code` = `not_payer` `too_early` `bad_signature` `insufficient_balance` `user_rejected` など）で返る。

届ける係（`server/relay.cjs`）が止める物: 決めた宛先と操作の外・ログイン中の人の署名でない物・サーバーの注文と条件が違う支払い・制裁リストに当たる当事者・1 人の 1 日の回数と開いている総額とサイト全体の総額の上限・先に試して通らない物・自分のガス代が足りない時。送る時は 1 本ずつ順に・番号は自分で数える・届けた物も断った物も 1 行ずつ記録。
見張り（`server/watcher.cjs`）: 出来事を写す（同じ物は 2 度写さない・ファイルを消して読み直しても同じ状態）・期限の 3 日前と前日に知らせる・知らせが 2 つとも送れた取引だけ期間の経過の放出を届ける・帳尻と届ける係の残高と遅れと通貨の停止を見て警告。

## どの通貨・どの鎖でも使う

契約は 1 つの通貨に 1 つ。通貨と 1 件の上限は作る時に決まり、変えられない。工場（`contracts/EscrowFactory.sol`）が、通貨ごとの契約を決まったアドレスに作る（誰でも呼べる・工場は作った契約に権限を持たない）。通貨ごとに分かれるので、ある通貨の不具合や凍結がほかの通貨の預かり金に及ばない。

払い方は 2 つ。どちらも、届ける人は額も相手も変えられない。

| 払い方（SDK の `payMethod`） | 使える通貨 | 依頼者の操作 |
|---|---|---|
| `eip3009`（署名だけの送金） | USDC・JPYC・EURC など | 署名 1 回・ガス代なし |
| `allowance`（許可 + 支払いの署名） | どの ERC-20 でも | permit のある通貨（`permit: true`）は署名 2 回・ガス代なし。無い通貨（USDT など）は最初の 1 回だけ自分で許可を送り、あとは署名 1 回 |

```js
// 知っている通貨は設定を引ける（署名の名前・版・桁は、鎖の上の値と突き合わせ済み = reports/tokens.md）
const pay = Yenrail({ contract, rpcUrl, relay, ...Yenrail.token(8453, 'USDC') });   // Base の USDC
// 知らない通貨は自分で渡す
const pay2 = Yenrail({ contract, token, tokenName, tokenVersion, decimals: 6, payMethod: 'allowance', permit: true, chainId, relay });
```

```
node scripts/check-tokens.cjs                                              # SDK の通貨の設定を、5 つの鎖の本物の値と突き合わせる → reports/tokens.md
TOKEN=USDC FORK_URL=https://polygon.drpc.org npx hardhat run scripts/run-all.cjs   # 本物の USDC の写しで 20 の型 → reports/run-fork-usdc.md
```

受けない通貨: 送金で目減りする通貨・残高が勝手に増減する通貨（入金の額が合わなければ開けない）・鎖そのものの通貨（ETH・POL。包んだ通貨を使う）。
サーバーの見本（`server/relay.cjs`・`server/watcher.cjs`）は `decimals` を渡すと、その桁で上限と帳尻を数える。

取引の型は 1 つ（同意 → 納品の宣言 → 確認か期間の経過）で、期間と差し戻しの回数を条件で変える。役務・データの売り買い・物の売り買い（発送を納品の宣言にし、追跡番号の指紋を残す）に使える。分けて払う時は取引を複数開く。第三者が決める仲裁は無い（当事者の合意の分割と、時間の決まりだけ）。

## まだ無い物

スマート契約の財布（Safe など）の署名での操作（自分で送る道は使える）・第三者の仲裁を選べる型・EVM でない鎖。使用許諾（ライセンス）は、公開を決める時に決める。

外の監査・本番への配置・サイトへの組み込み。テスト網での通し（`scripts/testnet.cjs run`）と、スマホの財布での署名（`/sign-test`）は、台本とページはできていて、人の手（蛇口から POL と JPYC を受け取る・スマホで開く）を待っている。JPYC 社が届ける係ごしの送金を償還として受け付けるかは、JPYC 社への問い合わせ待ち。
