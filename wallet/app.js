// The passkey wallet's screen. Static: host this folder (index.html, app.js, core.js, ethers.umd.min.js, config.json)
// on its own origin. Keys never leave this origin; pages that want a payment talk to it through a popup.
(async function () {
  'use strict';
  const C = window.WalletCore;
  const query = new URLSearchParams(location.search);
  const ja = query.get('lang') ? query.get('lang') === 'ja' : /^ja/i.test(navigator.language || '');
  const T = ja
    ? {
        wallet: '財布', lead: 'アプリを入れずに、パスキー（指紋・顔・PIN）で使える財布です。鍵はあなたのパスキーの中にあり、誰も預かりません。',
        create: '財布を作成', open: 'パスキーでログイン', openOther: 'ほかの端末で作った財布を開く', noPasskey: 'パスキーが使えない時', deviceCreate: 'この端末だけの財布を作成',
        deviceNote: 'この端末のブラウザに鍵を保存します。ブラウザのデータを消すと戻せないため、鍵の控えを保管してください。', showKey: '鍵の控えを表示', keyCopy: '鍵の控え（人に見せないでください）',
        balance: '残高', address: 'この財布の住所', copy: 'コピー', copied: 'コピーしました', receive: '受け取り', send: '送金', gift: 'リンクで渡す', buy: 'JPYC の入手', back: '戻る',
        pendingTitle: '支払い待ちの署名', pendingNeed: (x) => `あと ${x} 届くと、待っている支払いがすべて実行されます。`, until: '期限：', cancelSig: '取り消し', cancelled: '取り消しました。',
        giftsTitle: '渡したリンク', unclaimed: '受け取り待ち', claimed: '受け取り済み', reclaim: '取り戻し', payLinksTitle: '受け取りリンク', historyTitle: '履歴', csv: 'CSV で保存', noHistory: 'まだ取引はありません。', historyError: '履歴を読めませんでした（RPC の範囲の制限）。',
        in: '受け取り', out: '支払い', fee: '手数料', feeIncl: 'うち手数料', issued: 'JPYC の発行', giftOut: 'リンクで渡した分', askLink: '持っている人に頼むリンクを作成', to: '宛先', amount: '金額', memo: 'メモ（相手に表示）', makeLink: 'リンクを作成', sendNow: '送金',
        sendNote: (f) => `手数料 ${f} を上乗せして送ります。相手には入力した金額が届きます。ガス代はかかりません。`,
        giftNote: (f) => `リンクを開いた人が受け取れます。手数料は ${f} です（渡す時と受け取る時の 1 回ずつ）。受け取られる前なら取り戻せます。`,
        giftReady: 'リンクを作成しました。送りたい相手にだけ渡してください。', shareLine: 'LINE で送る',
        receiveNote: 'この住所に JPYC を送ってもらえます。金額を決めて受け取りリンクを作ると、相手はリンクを開いてパスキーで支払えます。サイトは要りません。',
        payLinkNote: (f) => `リンクから支払われた額のうち ${f} が手数料になります。`, payLinkReady: '受け取りリンクを作成しました。',
        buySteps: ['JPYC EX で本人確認をします（初回だけ）。', 'この財布の住所を JPYC EX に登録します。', '銀行振込で JPYC を購入します。届くとこの財布の残高に表示されます。'], buyOpen: 'JPYC EX を開く',
        buyOr: '持っている人に「リンクで渡す」で送ってもらうこともできます。', faucet: 'テスト用の JPYC を受け取り（デモ）',
        claimTitle: 'JPYC の受け取り', claimAmount: '受け取れる額', claimDo: '受け取り', claimEmpty: 'このリンクは受け取り済みか、残高がありません。', claimDone: '受け取りました。',
        claimNeedWallet: '受け取るには財布が要ります。パスキーで 1 分かからず作れます。',
        payTitle: '支払いの依頼', payTo: '支払い先', payDo: '支払い', payDone: '支払いました。', payFeeNote: (f) => `${f} は受け取る人の取り分から引かれます。ガス代はかかりません。`,
        shortBalance: (b) => `残高が足りません（残高 ${b}）。`,
        approveTitle: (o) => `${o} からの支払いの依頼`, connectTitle: (o) => `${o} がこの財布を使おうとしています`, shop: '支払い先', shopMemo: 'お店の説明', total: '支払う額', breakdown: '内訳',
        toShop: 'お店へ', feeTo: '手数料', validUntil: '署名の期限', aheadNote: 'いま残高が足りなくても署名できます。この財布に JPYC が届いた時に、お店が支払いを実行します。期限までに届かなければ何も起きません。',
        approve: '承認', reject: 'キャンセル', signed: '署名しました。お店の画面に戻ってください。', popupOnly: 'このページは、お店で支払う時に自動で開きます。',
        verified: '支払い先は署名の中身と一致しています。', directNote: 'この署名は宛先への送金にだけ使えます。',
        subTitle: (o) => `${o} からの定期払いの申し込み`, perPeriod: '1 回の額', every: (d) => `${d} 日ごと`, times: (n) => `最大 ${n} 回`,
        subNote: '各回は、その回の期間の中で 1 度だけ引き落とされます。払えなかった回は後から引き落とされません。いつでも解約できます。',
        permitTitle: (o) => `${o} からの定期払いの準備`, permitCap: '引き落としに使える上限', permitNote: '定期払いの契約だけが使えます。ほかの定期払いの分を含んだ合計です。引き落としは、別に署名する定期払いの内容のとおりにだけ行われます。',
        voidTitle: (o) => `${o} からの、予約した支払いの取り消し`, voidNote: '前に署名した支払いを無効にします。お金は動きません。取り消した支払いは、もう誰も使えません。', voidOf: '取り消す支払い',
        cancelTitle: (o) => `${o} からの定期払いの解約`, cancelNote: 'この定期払いを解約します。以後の引き落としはありません。',
        msgTitle: (o) => `${o} からの、文への署名の依頼`, msgNote: 'お金は動きません。文の中身を確かめてから承認してください。',
        offerTitle: (o) => `${o} からの、取引の条件への同意`, payer: '依頼者', received: '受け取る額', days: (n) => `${n} 日`, deliverWithin: '納品の期限', reviewPeriod: '確認の期間', rejects: (n) => `差し戻しは最大 ${n} 回`, revisionPeriod: '差し戻された後の作り直しの期間', dealAmount: '取引の額', otherParty: '相手', dealUnread: 'この取引の中身をチェーンから読めませんでした。番号を確かめてから署名してください。',
        offerNote: '依頼者がこの条件で払うと、取引が始まります。代金は契約が持ち、どちらも一人では引き出せません。',
        dealPayTitle: (o) => `${o} からの、取引の代金の支払い`, escrowNote: '代金は取引の契約に入り、受け取った側が確かめた時に支払い先へ送られます。支払い先と条件は署名の中身と一致しています。', feeKept: (a) => `取り消しや返金で代金が戻る時も、手数料のうち ${a} は戻りません。`,
        actTitle: (o) => `${o} からの、取引の操作`, deal: '取引', acts: { accept: '条件に同意', cancel: '取り下げ', deliver: '納品', release: '受け取りの確認（支払い先へ送る）', reject: '差し戻し', reclaim: '期限切れの取り戻し', refund: '全額の返金', proposeSplit: '分け方の提案', acceptSplit: '分け方に同意', extend: '期限の延長', dispute: '異議' },
        splitArg: '支払い先の分', extendArg: '新しい期限',
        shopBtn: 'お店の受け取り', shopTitle: 'お店の受け取り',
        shopLead: '注文ごとに別のアドレスで受け取るための鍵です。下の受け取りの鍵（xpub）をお店のサーバーの PAYEE_KEY に入れます。サーバーはアドレスを作れますが、お金は動かせません。動かせるのはこの財布だけです。',
        xpub: '受け取りの鍵（xpub）', scanTitle: '受け取りアドレスの残高', scanNote: (n, m) => `注文用の最初の ${n} 個と、定期払い用の最初の ${m} 個を調べました。`, scanMore: 'もっと調べる',
        shopTotal: '合計', none: '残高のあるアドレスはありません。', orderAddr: (i) => `注文用 #${i}`, subAddr: (i) => `定期払い用 #${i}`, siteAddr: (site, i) => `${site} の取引 #${i}`, sentFrom: (w) => `送り元：${w}（1 つのアドレスだけから送り、ほかとまとめません）`, fromMain: 'この財布', noSingle: (b) => `1 つのアドレスで足りる残高がありません（いちばん多いアドレス：${b}）。まとめるとアドレスどうしがつながるため、自動ではまとめません。`, redeemNote: 'まとめずに、それぞれのアドレスから直接円に戻せます（JPYC EX にそのアドレスを登録してから償還します）。まとめるより、つながりが残りません。', sweepMore: 'この財布にまとめる（おすすめしません）', copyAddr: 'アドレスをコピー', dealAddr: '受け取り先：この取引だけのアドレス（この財布の中。ほかの取引とはチェーンの上でつながりません）',
        sweep: 'この財布にまとめる', sweepNote: (f) => `1 アドレスごとに中継の手数料 ${f} がかかります。まとめると、これらのアドレスが同じ持ち主だとチェーンの上で分かります。`, sweepDone: (n) => `${n} 個のアドレスからまとめました。`, sweepSkip: (f) => `${f} 以下のアドレスは手数料に足りないため残しました。`,
        phraseShow: '回復フレーズを表示', phraseNote: 'この財布の鍵から作った 12 語です。scripts/refund.cjs や sweep.cjs で使えます。人に見せないでください。',
        refundTitle: (o) => `${o} からの、お店の送金の依頼`, fromShop: 'お店の受け取りアドレスから送ります', sendTo: '送り先', sendFrom: '送り元', sendAmount: '送る額',
        outNote: '返金や JPYC EX への償還のための送金です。送り先と額が合っているかを確かめてください。', looking: 'お店のアドレスを探しています…',
        errors: {
          no_passkey: 'このブラウザはパスキーに対応していません。', no_prf: 'このパスキーでは財布の鍵を作れません（PRF 拡張に未対応）。別のブラウザか、「パスキーが使えない時」の方法を使ってください。',
          wrong_chain: '別のネットワークの署名です。', unknown_token: 'この財布が扱わない通貨の署名です。', unsupported: 'この財布が扱わない種類の署名です。', not_me: 'この財布の署名ではありません。',
          unknown_contract: '知らない契約あての署名のため、断りました。', unverified: '支払い先を確かめられないため、断りました。', malformed: '署名の依頼の形が正しくありません。',
          relay: '送金の中継に失敗しました：', bad_address: '宛先の住所が正しくありません。', bad_amount: '金額が正しくありません。', cancelled: 'キャンセルしました。', bad_link: 'リンクが正しくありません。',
        },
      }
    : {
        wallet: 'Wallet', lead: 'A wallet with no app to install: you open it with a passkey (fingerprint, face or PIN). The key lives in your passkey, and nobody holds your money.',
        create: 'Create wallet', open: 'Sign in with passkey', openOther: 'Open a wallet made on another device', noPasskey: 'No passkey?', deviceCreate: 'Create a wallet on this device only',
        deviceNote: 'The key is saved in this browser. Clearing the browser data loses it, so keep a copy of the key.', showKey: 'Show key backup', keyCopy: 'Key backup (never show it to anyone)',
        balance: 'Balance', address: 'This wallet\'s address', copy: 'Copy', copied: 'Copied', receive: 'Receive', send: 'Send', gift: 'Send as link', buy: 'Get JPYC', back: 'Back',
        pendingTitle: 'Signed, waiting for funds', pendingNeed: (x) => `Once ${x} more arrives, every waiting payment runs.`, until: 'Until ', cancelSig: 'Cancel', cancelled: 'Cancelled.',
        giftsTitle: 'Links you sent', unclaimed: 'Not claimed', claimed: 'Claimed', reclaim: 'Take back', payLinksTitle: 'Payment links', historyTitle: 'History', csv: 'Save CSV', noHistory: 'No transactions yet.', historyError: 'Could not read the history (RPC range limit).',
        in: 'Received', out: 'Paid', fee: 'Fee', feeIncl: 'incl. fee', issued: 'Issued', giftOut: 'Sent as a link', askLink: 'Ask someone who has JPYC (create a link)', to: 'To', amount: 'Amount', memo: 'Note (shown to the payer)', makeLink: 'Create link', sendNow: 'Send',
        sendNote: (f) => `A ${f} fee is added. The recipient gets the amount you enter. No gas needed.`,
        giftNote: (f) => `Whoever opens the link can claim it. The fee is ${f} (one when sending, one when claiming). You can take it back until it is claimed.`,
        giftReady: 'Link created. Give it only to the person it is for.', shareLine: 'Send with LINE',
        receiveNote: 'People can send JPYC to this address. Create a payment link with an amount, and anyone can pay it with a passkey. No website needed.',
        payLinkNote: (f) => `${f} of each payment through the link goes to the fee.`, payLinkReady: 'Payment link created.',
        buySteps: ['Verify your identity at JPYC EX (first time only).', 'Register this wallet\'s address at JPYC EX.', 'Buy JPYC by bank transfer. It shows up in this wallet\'s balance.'], buyOpen: 'Open JPYC EX',
        buyOr: 'Someone who has JPYC can also send it to you as a link.', faucet: 'Get test JPYC (demo)',
        claimTitle: 'Claim JPYC', claimAmount: 'You can claim', claimDo: 'Claim', claimEmpty: 'This link was claimed already, or it is empty.', claimDone: 'Claimed.',
        claimNeedWallet: 'You need a wallet to claim. It takes under a minute with a passkey.',
        payTitle: 'Payment request', payTo: 'Pay to', payDo: 'Pay', payDone: 'Paid.', payFeeNote: (f) => `${f} comes out of what the recipient receives. No gas needed.`,
        shortBalance: (b) => `Not enough balance (${b}).`,
        approveTitle: (o) => `Payment request from ${o}`, connectTitle: (o) => `${o} wants to use this wallet`, shop: 'Pay to', shopMemo: 'Shop\'s description', total: 'You pay', breakdown: 'Breakdown',
        toShop: 'To the shop', feeTo: 'Fee', validUntil: 'Signature valid until', aheadNote: 'You can sign even without enough balance now. When JPYC reaches this wallet, the shop runs the payment. If it does not arrive in time, nothing happens.',
        approve: 'Approve', reject: 'Cancel', signed: 'Signed. Go back to the shop.', popupOnly: 'This page opens by itself when you pay at a shop.',
        verified: 'The recipient matches what you are signing.', directNote: 'This signature can only send to the address shown.',
        subTitle: (o) => `Subscription from ${o}`, perPeriod: 'Each payment', every: (d) => `every ${d} days`, times: (n) => `at most ${n} times`,
        subNote: 'Each payment can be taken once, during its own period. A missed payment is never taken later. You can cancel at any time.',
        permitTitle: (o) => `Subscription set-up from ${o}`, permitCap: 'Limit for subscription payments', permitNote: 'Only the subscription contract can use it. The total includes your other subscriptions. Payments are taken only as a subscription you sign separately says.',
        voidTitle: (o) => `${o} asks you to cancel a payment you signed ahead`, voidNote: 'Voids a payment you signed earlier. No money moves. Once cancelled, no one can use it.', voidOf: 'Payment to cancel',
        cancelTitle: (o) => `Cancel a subscription from ${o}`, cancelNote: 'Ends this subscription. Nothing more will be taken.',
        msgTitle: (o) => `${o} asks you to sign a message`, msgNote: 'No money moves. Read the message before you approve.',
        offerTitle: (o) => `${o} asks you to agree to a deal`, payer: 'Payer', received: 'You receive', days: (n) => `${n} days`, deliverWithin: 'Deliver within', reviewPeriod: 'Review period', rejects: (n) => `at most ${n} revisions`, revisionPeriod: 'Time to redo the work after a revision request', dealAmount: 'Deal amount', otherParty: 'Other party', dealUnread: 'This deal could not be read from the chain. Check its number before you sign.',
        offerNote: 'The deal starts when the payer pays on these terms. The money stays in the contract; neither side can take it alone.',
        dealPayTitle: (o) => `Deal payment from ${o}`, escrowNote: 'The money goes into the deal contract and reaches the recipient when the payer confirms delivery. The recipient and terms match what you are signing.', feeKept: (a) => `If the deal is cancelled or refunded, ${a} of the fee is not returned.`,
        actTitle: (o) => `Deal step from ${o}`, deal: 'Deal', acts: { accept: 'Accept the terms', cancel: 'Withdraw', deliver: 'Deliver', release: 'Confirm and pay', reject: 'Send back for revision', reclaim: 'Take back after the deadline', refund: 'Refund in full', proposeSplit: 'Propose a split', acceptSplit: 'Accept the split', extend: 'Extend the deadline', dispute: 'Dispute' },
        splitArg: 'Recipient\'s share', extendArg: 'New deadline',
        shopBtn: 'Shop receiving', shopTitle: 'Shop receiving',
        shopLead: 'The key for an address per order. Put the receiving key (xpub) below in your shop server\'s PAYEE_KEY. The server can make addresses but never move the money; only this wallet can.',
        xpub: 'Receiving key (xpub)', scanTitle: 'Receiving addresses', scanNote: (n, m) => `Looked at the first ${n} order addresses and the first ${m} subscription addresses.`, scanMore: 'Look further',
        shopTotal: 'Total', none: 'No address holds anything.', orderAddr: (i) => `Order #${i}`, subAddr: (i) => `Subscription #${i}`, siteAddr: (site, i) => `${site} deal #${i}`, sentFrom: (w) => `From: ${w} (one address only, never combined with others)`, fromMain: 'this wallet', noSingle: (b) => `No single address holds enough (the largest holds ${b}). Combining would link the addresses, so the wallet does not do it on its own.`, redeemNote: 'You can turn each address back into yen on its own, without moving them together (register the address at JPYC EX, then redeem). That leaves no link between them.', sweepMore: 'Move to this wallet (not recommended)', copyAddr: 'Copy address', dealAddr: 'Paid to: an address for this deal only (in this wallet; not linked on chain to your other deals)',
        sweep: 'Move to this wallet', sweepNote: (f) => `The relay takes ${f} per address. Moving them shows on chain that these addresses have one owner.`, sweepDone: (n) => `Moved from ${n} address${n === 1 ? '' : 'es'}.`, sweepSkip: (f) => `Addresses with ${f} or less were left: not enough for the fee.`,
        phraseShow: 'Show recovery phrase', phraseNote: 'Twelve words made from this wallet\'s key, for scripts/refund.cjs and sweep.cjs. Never show them to anyone.',
        refundTitle: (o) => `Transfer request from ${o}, for the shop`, fromShop: 'Sent from one of the shop\'s receiving addresses', sendTo: 'To', sendFrom: 'From', sendAmount: 'Amount',
        outNote: 'A refund or a JPYC EX redemption. Check the address and the amount.', looking: 'Looking for the shop address…',
        errors: {
          no_passkey: 'This browser does not support passkeys.', no_prf: 'This passkey cannot make a wallet key (no PRF extension). Use another browser, or "No passkey?".',
          wrong_chain: 'The signature is for another network.', unknown_token: 'The signature is for a token this wallet does not handle.', unsupported: 'This wallet does not sign this kind of request.', not_me: 'The signature is not for this wallet.',
          unknown_contract: 'Refused: the signature pays a contract this wallet does not know.', unverified: 'Refused: the recipient could not be checked.', malformed: 'The signature request is malformed.',
          relay: 'The relay failed: ', bad_address: 'That address is not valid.', bad_amount: 'That amount is not valid.', cancelled: 'Cancelled.', bad_link: 'This link is not valid.',
        },
      };
  if (ja) document.documentElement.lang = 'ja';

  // ───────── Setup ─────────
  const cfg = await (await fetch('./config.json', { cache: 'no-store' })).json();
  const net = ethers.Network.from(cfg.chainId);
  // no response cache: a balance or history read right after a payment must see that payment
  const rpc = new ethers.JsonRpcProvider(new URL(cfg.rpcUrl, location.href).href, net, { staticNetwork: net, batchMaxCount: 1, cacheTimeout: -1 });
  const TOKEN_ABI = ['function balanceOf(address) view returns (uint256)', 'function authorizationState(address,bytes32) view returns (bool)', 'event Transfer(address indexed from,address indexed to,uint256 value)'];
  const PAID_ABI = ['event Paid(bytes32 indexed ref,address indexed payer,address indexed payee,address token,uint256 amount,address feeRecipient,uint256 feePaid)'];
  const token = cfg.tokens[0];
  const tokenC = new ethers.Contract(token.address, TOKEN_ABI, rpc);
  const relayBase = new URL(cfg.relayUrl, location.href).href.replace(/\/+$/, '');
  const same = (a, b) => !!a && !!b && String(a).toLowerCase() === String(b).toLowerCase();
  const amt = (raw) => C.fmt(raw, token.decimals) + ' ' + token.symbol;
  const short = (a) => a.slice(0, 6) + '…' + a.slice(-4);
  const err = (code, extra) => Object.assign(new Error((T.errors[code] || code) + (extra || '')), { code });
  const when = (sec) => new Date(sec * 1000).toLocaleString(ja ? 'ja-JP' : 'en-US', { dateStyle: 'medium', timeStyle: 'short' });

  const KEY = 'ewallet.v1';
  const store = Object.assign({ kind: null, credId: null, address: null, deviceKey: null, signed: [], gifts: [], payLinks: [] }, JSON.parse(localStorage.getItem(KEY) || '{}'));
  const save = () => localStorage.setItem(KEY, JSON.stringify(store));
  let me = null; // ethers.Wallet once unlocked

  let relayInfoCache = null;
  async function relayInfo() {
    if (!relayInfoCache) {
      if (!cfg.relayUrl) throw err('relay', 'no relay is set'); // a wallet without a relay: nothing to ask
      const r = await fetch(relayBase + '/info');
      relayInfoCache = await r.json();
      if (!r.ok) throw err('relay', relayInfoCache.error && relayInfoCache.error.message);
    }
    return relayInfoCache;
  }
  async function relayFee() {
    const info = await relayInfo();
    const t = info.tokens.find((x) => same(x.address, token.address));
    if (!t) throw err('relay', 'token');
    return ethers.parseUnits(t.minFee, token.decimals);
  }
  async function relayPost(path, body) {
    const r = await fetch(relayBase + path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) throw err('relay', (j.error && j.error.message) || 'HTTP ' + r.status);
    return j;
  }
  const chainNow = async () => (await rpc.getBlock('latest')).timestamp;

  /** Pay through the relay: one signature from `signer`, payee gets total - fee, the relay gets the fee and pays the gas. */
  async function paySplit({ signer, payee, total, ref }) {
    const info = await relayInfo();
    if (!(cfg.splitters || []).some((s) => same(s, info.splitter))) throw err('relay', 'splitter');
    const fee = await relayFee();
    const validBefore = (await chainNow()) + 600;
    const typed = C.splitTyped({ token, chainId: cfg.chainId, payer: signer.address, splitter: info.splitter, payee, total, ref, fee, feeRecipient: info.feeRecipient, validBefore });
    const sig = await C.sign(signer, typed);
    const r = await relayPost('/pay', { token: token.address, payer: signer.address, payee, amount: BigInt(total).toString(), ref, fee: fee.toString(), feeRecipient: info.feeRecipient, validAfter: '0', validBefore: String(validBefore), sig });
    return r.txHash;
  }

  // ───────── Passkeys ─────────
  const rnd = (n) => crypto.getRandomValues(new Uint8Array(n));
  async function prfGet(credId) {
    if (!window.PublicKeyCredential) throw err('no_passkey');
    const a = await navigator.credentials.get({
      publicKey: { challenge: rnd(32), allowCredentials: credId ? [{ type: 'public-key', id: C.b64u.dec(credId) }] : [], userVerification: 'required', extensions: { prf: { eval: { first: C.PRF_SALT } } } },
    });
    const r = (a.getClientExtensionResults() || {}).prf;
    if (!r || !r.results || !r.results.first) throw err('no_prf');
    return { out: r.results.first, credId: C.b64u.enc(new Uint8Array(a.rawId)) };
  }
  function useKey(key, rec) {
    me = new ethers.Wallet(key);
    Object.assign(store, rec, { address: me.address });
    save();
    return me;
  }
  async function createPasskey() {
    if (!window.PublicKeyCredential) throw err('no_passkey');
    const cred = await navigator.credentials.create({
      publicKey: {
        rp: { name: cfg.name || T.wallet },
        user: { id: rnd(16), name: (cfg.name || 'wallet') + ' ' + new Date().toISOString().slice(0, 10), displayName: cfg.name || T.wallet },
        challenge: rnd(32),
        pubKeyCredParams: [{ type: 'public-key', alg: -7 }, { type: 'public-key', alg: -257 }],
        authenticatorSelection: { residentKey: 'required', userVerification: 'required' },
        extensions: { prf: { eval: { first: C.PRF_SALT } } },
      },
    });
    const prf = (cred.getClientExtensionResults() || {}).prf;
    if (!prf || prf.enabled === false) throw err('no_prf');
    const credId = C.b64u.enc(new Uint8Array(cred.rawId));
    // Some browsers give the PRF output at creation; others only when the passkey is used.
    const out = prf.results && prf.results.first ? prf.results.first : (await prfGet(credId)).out;
    return useKey(C.deriveKey(out), { kind: 'passkey', credId, deviceKey: null });
  }
  async function openPasskey(anyDevice) {
    const { out, credId } = await prfGet(anyDevice || store.kind !== 'passkey' ? null : store.credId);
    return useKey(C.deriveKey(out), { kind: 'passkey', credId, deviceKey: null });
  }
  function createDevice() {
    const key = ethers.Wallet.createRandom().privateKey;
    return useKey(key, { kind: 'device', credId: null, deviceKey: key });
  }
  const unlockDevice = () => useKey(store.deviceKey, { kind: 'device' });

  // ───────── Screen helpers ─────────
  const app = document.getElementById('app');
  function h(tag, attrs, ...kids) {
    const n = document.createElement(tag);
    for (const [k, v] of Object.entries(attrs || {})) {
      if (v == null || v === false) continue;
      if (k === 'class') n.className = v;
      else if (k.startsWith('on')) n.addEventListener(k.slice(2), v);
      else n.setAttribute(k, v === true ? '' : v);
    }
    for (const k of kids.flat()) if (k != null && k !== false) n.append(k.nodeType ? k : String(k));
    return n;
  }
  const show = (...kids) => app.replaceChildren(...kids);
  const btn = (label, onclick, cls, attrs) => h('button', Object.assign({ type: 'button', class: cls || 'primary', onclick }, attrs || {}), label);
  const msg = (text, cls) => h('p', { class: cls || 'note' }, text);
  async function copy(text, b) {
    try {
      await navigator.clipboard.writeText(text);
      if (b) {
        const was = b.textContent;
        b.textContent = T.copied;
        setTimeout(() => (b.textContent = was), 1200);
      }
    } catch (e) {
      prompt(T.copy, text);
    }
  }
  // Run an action from a button: disable it, show the error under it, never lose the screen.
  function action(fn) {
    return async (ev) => {
      const b = ev && ev.currentTarget;
      const box = b && b.parentElement;
      const old = box && box.querySelector('.error');
      if (old) old.remove();
      if (b) b.disabled = true;
      try {
        await fn(ev);
      } catch (e) {
        const text = e && e.name === 'NotAllowedError' ? T.errors.cancelled : (e && e.message) || String(e);
        if (box && box.isConnected) box.append(h('p', { class: 'error', role: 'alert' }, text));
      } finally {
        if (b && b.isConnected) b.disabled = false;
      }
    };
  }
  const header = (title, onBack) => h('header', {}, onBack ? btn(T.back, onBack, 'link back') : null, h('h1', {}, title));

  // ───────── Unlock ─────────
  /** The sign-in screen. Resolves once the wallet is open. `intro` sits above (a claim, a payment, a site's request). */
  function unlockScreen(intro, onCancel) {
    return new Promise((resolve) => {
      if (me) return resolve(me);
      if (store.kind === 'device' && store.deviceKey) return resolve(unlockDevice());
      const done = (fn) => action(async () => resolve(await fn()));
      const kids = [header(T.wallet), intro || null, msg(T.lead)];
      if (store.kind === 'passkey') kids.push(h('div', { class: 'stack' }, btn(T.open, done(() => openPasskey(false)))));
      else kids.push(h('div', { class: 'stack' }, btn(T.create, done(createPasskey)), btn(T.openOther, done(() => openPasskey(true)), 'secondary')));
      const fallback = h('details', { class: 'fallback' }, h('summary', {}, T.noPasskey), msg(T.deviceNote), h('div', {}, btn(T.deviceCreate, done(async () => createDevice()), 'secondary')));
      kids.push(fallback);
      if (onCancel) kids.push(h('div', { class: 'stack' }, btn(T.reject, onCancel, 'secondary')));
      show(...kids);
    });
  }

  // ───────── Home ─────────
  async function home() {
    await unlockScreen();
    const balEl = h('div', { class: 'balance' }, '…');
    const pendingEl = h('section', { hidden: true });
    const giftsEl = h('section', { hidden: true });
    const linksEl = h('section', { hidden: true });
    const histEl = h('section', {}, h('h2', {}, T.historyTitle), msg('…'));
    const addrBtn = btn(T.copy, (e) => copy(me.address, e.currentTarget), 'link');
    const kids = [
      header(T.wallet),
      h('div', { class: 'card' }, h('div', { class: 'label' }, T.balance), balEl, h('div', { class: 'addr' }, h('span', { title: me.address }, short(me.address)), addrBtn)),
      h('div', { class: 'grid' }, btn(T.receive, receiveScreen, 'tile'), btn(T.send, sendScreen, 'tile'), btn(T.gift, giftScreen, 'tile'), btn(T.buy, buyScreen, 'tile')),
      h('div', {}, btn(T.shopBtn, () => shopScreen(), 'secondary')),
    ];
    if (cfg.demoFaucet) kids.push(h('div', {}, btn(T.faucet, action(async () => {
      await fetch(new URL(cfg.demoFaucet, location.href).href, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ address: me.address }) });
      home();
    }), 'secondary')));
    kids.push(pendingEl, giftsEl, linksEl, histEl);
    if (store.kind === 'device') kids.push(h('details', { class: 'fallback' }, h('summary', {}, T.showKey), msg(T.deviceNote), h('code', { class: 'key' }, T.keyCopy + '：' + store.deviceKey)));
    show(...kids);

    const balance = await tokenC.balanceOf(me.address);
    balEl.textContent = amt(balance);
    renderPending(pendingEl, balance).catch(() => {});
    renderGifts(giftsEl).catch(() => {});
    renderPayLinks(linksEl);
    renderHistory(histEl).catch(() => {
      histEl.replaceChildren(h('h2', {}, T.historyTitle), msg(T.historyError));
    });
  }

  // Signatures made for shops that are still waiting (signed ahead, or not yet sent). Gone once used, cancelled or expired.
  async function renderPending(el, balance) {
    const now = await chainNow();
    const keep = [];
    for (const s of store.signed) {
      if (!same(s.from, me.address) || s.validBefore <= now) continue;
      const t = new ethers.Contract(s.token, TOKEN_ABI, rpc);
      if (await t.authorizationState(s.from, s.nonce)) continue;
      keep.push(s);
    }
    store.signed = store.signed.filter((s) => !same(s.from, me.address) || keep.includes(s));
    save();
    if (!keep.length) return;
    const owed = keep.reduce((n, s) => n + BigInt(s.total), 0n);
    const rows = keep.map((s) =>
      h('li', {}, h('div', {}, h('strong', {}, amt(s.total)), ' ', s.origin, s.memo ? ' / ' + s.memo : ''), h('div', { class: 'note' }, T.until + when(s.validBefore)),
        btn(T.cancelSig, action(async () => {
          const typed = C.cancelTyped({ token, chainId: cfg.chainId, authorizer: me.address, nonce: s.nonce });
          await relayPost('/cancel', { token: s.token, authorizer: me.address, nonce: s.nonce, sig: await C.sign(me, typed) });
          home();
        }), 'link')));
    el.hidden = false;
    el.replaceChildren(h('h2', {}, T.pendingTitle), owed > balance ? msg(T.pendingNeed(amt(owed - balance)), 'note strong') : null, h('ul', { class: 'list' }, rows),
      owed > balance ? btn(T.buy, buyScreen, 'secondary') : null);
  }

  async function renderGifts(el) {
    const mine = store.gifts.filter((g) => same(g.from, me.address));
    if (!mine.length) return;
    const fee = await relayFee();
    const rows = [];
    for (const g of mine.slice(-10).reverse()) {
      const left = await tokenC.balanceOf(g.address);
      const open = left > fee;
      rows.push(h('li', {}, h('div', {}, h('strong', {}, amt(g.amount)), ' ', open ? T.unclaimed : T.claimed, ' ', h('span', { class: 'note' }, when(g.at))),
        open ? h('div', {}, btn(T.copy, (e) => copy(C.giftLink(location.href, g.key), e.currentTarget), 'link'), ' ',
          btn(T.reclaim, action(async () => {
            await paySplit({ signer: new ethers.Wallet(g.key), payee: me.address, total: left, ref: C.randomRef() });
            home();
          }), 'link')) : null));
    }
    el.hidden = false;
    el.replaceChildren(h('h2', {}, T.giftsTitle), h('ul', { class: 'list' }, rows));
  }

  function renderPayLinks(el) {
    const mine = store.payLinks.filter((l) => same(l.to, me.address));
    if (!mine.length) return;
    el.hidden = false;
    el.replaceChildren(h('h2', {}, T.payLinksTitle), h('ul', { class: 'list' }, mine.slice(-10).reverse().map((l) =>
      h('li', {}, h('div', {}, h('strong', {}, l.amount + ' ' + token.symbol), l.memo ? ' ' + l.memo : ''), btn(T.copy, (e) => copy(l.url, e.currentTarget), 'link')))));
  }

  // Payments through PaySplitter (with the other party and the fee), plus plain transfers (issue, redemption, other wallets).
  async function loadHistory() {
    const head = await rpc.getBlockNumber();
    const fromBlock = Math.max(0, head - (cfg.historyBlocks || 50000));
    const meTopic = ethers.zeroPadValue(me.address, 32);
    const paidI = new ethers.Interface(PAID_ABI);
    const transferI = new ethers.Interface(TOKEN_ABI);
    const paidTopic = paidI.getEvent('Paid').topicHash;
    const transferTopic = transferI.getEvent('Transfer').topicHash;
    const rows = [];
    const refsMemo = new Map();
    for (const l of store.payLinks) for (let n = 0; n < 20; n++) refsMemo.set(C.linkRef(l.id, n), l.memo || l.id);
    for (const s of cfg.splitters || []) {
      for (const topics of [[paidTopic, null, meTopic], [paidTopic, null, null, meTopic]]) {
        for (const log of await rpc.getLogs({ address: s, topics, fromBlock })) {
          const ev = paidI.parseLog(log);
          if (!same(ev.args.token, token.address)) continue;
          const out = same(ev.args.payer, me.address);
          rows.push({ block: log.blockNumber, tx: log.transactionHash, dir: out ? 'out' : 'in', other: out ? ev.args.payee : ev.args.payer, amount: out ? ev.args.amount : ev.args.amount - ev.args.feePaid, fee: ev.args.feePaid, memo: refsMemo.get(ev.args.ref) || '' });
        }
      }
    }
    const isSplitter = (a) => (cfg.splitters || []).some((s) => same(s, a));
    for (const topics of [[transferTopic, meTopic], [transferTopic, null, meTopic]]) {
      for (const log of await rpc.getLogs({ address: token.address, topics, fromBlock })) {
        const ev = transferI.parseLog(log);
        const out = same(ev.args.from, me.address);
        const other = out ? ev.args.to : ev.args.from;
        if (isSplitter(other)) continue; // shown above, with the real other party
        rows.push({ block: log.blockNumber, tx: log.transactionHash, dir: out ? 'out' : 'in', other, amount: ev.args.value, fee: 0n, memo: '' });
      }
    }
    // the same payment can show up twice when this wallet is both sides (a gift claimed back); keep one per tx and direction
    const seen = new Set();
    const list = rows.filter((r) => (seen.has(r.tx + r.dir) ? false : seen.add(r.tx + r.dir))).sort((a, b) => b.block - a.block).slice(0, 50);
    const times = new Map();
    for (const b of [...new Set(list.map((r) => r.block))]) times.set(b, (await rpc.getBlock(b)).timestamp);
    for (const r of list) {
      r.time = times.get(r.block);
      if (r.other === ethers.ZeroAddress) r.memo = r.memo || T.issued; // newly issued to this wallet
      if (store.gifts.some((g) => same(g.address, r.other))) r.memo = r.memo || T.giftOut;
    }
    return list;
  }
  async function renderHistory(el) {
    const list = await loadHistory();
    const csvBtn = list.length ? btn(T.csv, () => {
      const rowsCsv = [[ja ? '日時' : 'Date', ja ? '種類' : 'Type', ja ? '相手' : 'Counterparty', T.amount, T.fee, ja ? 'メモ' : 'Note', ja ? '取引' : 'Transaction']]
        .concat(list.map((r) => [new Date(r.time * 1000).toISOString(), r.dir === 'in' ? T.in : T.out, r.other, ethers.formatUnits(r.amount, token.decimals), ethers.formatUnits(r.fee, token.decimals), r.memo, r.tx]));
      const text = '﻿' + rowsCsv.map((r) => r.map((c) => '"' + String(c).replace(/"/g, '""') + '"').join(',')).join('\r\n');
      const a = h('a', { href: URL.createObjectURL(new Blob([text], { type: 'text/csv' })), download: 'wallet-' + me.address.slice(2, 8) + '.csv' });
      a.click();
    }, 'link') : null;
    el.replaceChildren(h('div', { class: 'row' }, h('h2', {}, T.historyTitle), csvBtn),
      list.length ? h('ul', { class: 'list' }, list.map((r) => h('li', { class: r.dir },
        h('div', {}, h('strong', {}, (r.dir === 'in' ? '+' : '−') + amt(r.amount)), ' ', r.dir === 'in' ? T.in : T.out, r.memo ? ' / ' + r.memo : ''),
        h('div', { class: 'note' }, when(r.time) + '　' + short(r.other) + (r.fee > 0n && r.dir === 'out' ? '　' + T.feeIncl + '：' + amt(r.fee) : ''))))) : msg(T.noHistory));
  }

  // ───────── Receive, send, gift, buy ─────────
  // ───────── The shop's receiving addresses (an address per order) ─────────
  let shopScan = { checkout: 50, subscriptions: 20 };
  // the receiving addresses (shop orders, subscriptions, marketplace deals) that hold something
  async function receivingHeld(key) {
    const addrs = C.shopAddresses(key, shopScan.checkout, C.RANGES.checkout, true).concat(C.shopAddresses(key, shopScan.subscriptions, C.RANGES.subscriptions, true));
    // the deal addresses marketplaces gave this wallet (a new one per deal)
    for (const site of store.sites || []) addrs.push(...C.siteAddresses(key, site, shopScan.subscriptions, true).map((a) => Object.assign(a, { site })));
    const bals = [];
    for (let i = 0; i < addrs.length; i += 10) bals.push(...(await Promise.all(addrs.slice(i, i + 10).map((a) => tokenC.balanceOf(a.address)))));
    return addrs.map((a, i) => Object.assign(a, { balance: bals[i] })).filter((a) => a.balance > 0n);
  }
  const addrName = (a) => (a.site ? T.siteAddr(new URL(a.site).host, a.index) : a.range ? T.subAddr(a.index) : T.orderAddr(a.index));

  async function shopScreen(notice) {
    const key = me.privateKey;
    const xpub = C.shopXpub(key);
    const listEl = h('section', {}, h('h2', {}, T.scanTitle), msg('…'));
    const phraseEl = h('details', { class: 'fallback' }, h('summary', {}, T.phraseShow), msg(T.phraseNote), h('code', { class: 'key', 'data-phrase': '' }, C.shopPhrase(key)));
    show(...[header(T.shopTitle, home), typeof notice === 'string' ? msg(notice, 'ok') : null, h('p', { class: 'note' }, T.shopLead),
      h('div', { class: 'card' }, h('div', { class: 'label' }, T.xpub), h('code', { class: 'key', 'data-xpub': '' }, xpub), btn(T.copy, (e) => copy(xpub, e.currentTarget), 'link')),
      listEl, phraseEl].filter(Boolean));
    const held = await receivingHeld(key);
    const total = held.reduce((x, a) => x + a.balance, 0n);
    const fee = await relayFee().catch(() => null);
    const kids = [h('h2', {}, T.scanTitle), h('p', { class: 'note' }, T.scanNote(shopScan.checkout, shopScan.subscriptions))];
    if (!held.length) kids.push(msg(T.none));
    else {
      kids.push(h('div', { class: 'card' }, h('div', { class: 'label' }, T.shopTotal), h('div', { class: 'balance', 'data-shop-total': '' }, amt(total))));
      kids.push(h('ul', { class: 'list' }, held.map((a) => h('li', {}, h('span', {}, addrName(a)), h('span', { class: 'mono', title: a.address }, short(a.address)), h('b', {}, amt(a.balance)), btn(T.copyAddr, (e) => copy(a.address, e.currentTarget), 'link')))));
      kids.push(h('p', { class: 'note', 'data-redeem-note': '' }, T.redeemNote));
      if (fee != null) {
        const more = h('details', { class: 'fallback' }, h('summary', {}, T.sweepMore), h('p', { class: 'note' }, T.sweepNote(amt(fee))));
        kids.push(more);
        more.append(btn(T.sweep, action(async () => {
          let n = 0;
          let skipped = false;
          for (const a of held) {
            if (a.balance <= fee) {
              skipped = true;
              continue;
            }
            await paySplit({ signer: a.wallet, payee: me.address, total: a.balance, ref: C.randomRef() });
            n++;
          }
          await shopScreen(T.sweepDone(n) + (skipped ? ' ' + T.sweepSkip(amt(fee)) : ''));
        })));
      }
    }
    kids.push(btn(T.scanMore, () => {
      shopScan = { checkout: shopScan.checkout + 100, subscriptions: shopScan.subscriptions + 20 };
      shopScreen();
    }, 'link'));
    listEl.replaceChildren(...kids);
  }
  // which shop receiving address this is (for signing a refund from it): looked up in the first ones of each range
  let shopIndex = null;
  function shopWalletFor(address) {
    if (!me) return null;
    if (!shopIndex || shopIndex.key !== me.address) {
      const map = new Map();
      for (const a of C.shopAddresses(me.privateKey, 400, C.RANGES.checkout).concat(C.shopAddresses(me.privateKey, 100, C.RANGES.subscriptions))) map.set(a.address.toLowerCase(), a);
      shopIndex = { key: me.address, map };
    }
    const a = shopIndex.map.get(String(address).toLowerCase());
    return a ? Object.assign({}, a, { wallet: C.shopAddresses(me.privateKey, a.index + 1, a.range, true)[a.index].wallet }) : null;
  }

  // which of a site's receiving addresses this is (the server says which index; otherwise the first ones are searched)
  function siteWalletFor(site, address, index) {
    if (!me) return null;
    if (Number.isInteger(index) && index >= 0 && index < 0x80000000) {
      const a = C.siteAddresses(me.privateKey, site, 1, true, index)[0];
      return same(a.address, address) ? a : null;
    }
    return C.siteAddresses(me.privateKey, site, 300, true).find((a) => same(a.address, address)) || null;
  }

  function receiveScreen() {
    const amountIn = h('input', { inputmode: 'decimal', placeholder: '1000', 'aria-label': T.amount });
    const memoIn = h('input', { maxlength: '120', 'aria-label': T.memo });
    const out = h('div');
    show(header(T.receive, home),
      h('div', { class: 'card' }, h('div', { class: 'label' }, T.address), h('code', { class: 'full' }, me.address), btn(T.copy, (e) => copy(me.address, e.currentTarget), 'secondary')),
      msg(T.receiveNote),
      h('label', {}, T.amount + '（' + token.symbol + '）', amountIn), h('label', {}, T.memo, memoIn),
      h('div', { class: 'stack' }, btn(T.makeLink, action(async () => {
        const amount = amountIn.value.trim();
        if (!/^\d+(\.\d+)?$/.test(amount) || ethers.parseUnits(amount, token.decimals) <= (await relayFee())) throw err('bad_amount');
        const id = ethers.hexlify(ethers.randomBytes(8)).slice(2);
        const url = C.payLink(location.href, { to: me.address, amount, memo: memoIn.value.trim(), id });
        store.payLinks.push({ id, to: me.address, amount, memo: memoIn.value.trim(), url, at: Math.floor(Date.now() / 1000) });
        save();
        out.replaceChildren(msg(T.payLinkReady, 'ok'), h('code', { class: 'full' }, url), btn(T.copy, (e) => copy(url, e.currentTarget), 'secondary'), msg(T.payLinkNote(amt(await relayFee()))));
      }))), out);
  }

  async function sendScreen() {
    const fee = await relayFee();
    const toIn = h('input', { placeholder: '0x…', 'aria-label': T.to, autocomplete: 'off' });
    const amountIn = h('input', { inputmode: 'decimal', placeholder: '1000', 'aria-label': T.amount });
    const out = h('div');
    show(header(T.send, home), h('label', {}, T.to, toIn), h('label', {}, T.amount + '（' + token.symbol + '）', amountIn), msg(T.sendNote(amt(fee))),
      h('div', { class: 'stack' }, btn(T.sendNow, action(async () => {
        const to = toIn.value.trim();
        if (!ethers.isAddress(to) || same(to, me.address)) throw err('bad_address');
        if (!/^\d+(\.\d+)?$/.test(amountIn.value.trim())) throw err('bad_amount');
        const value = ethers.parseUnits(amountIn.value.trim(), token.decimals);
        if (value <= 0n) throw err('bad_amount');
        // one address pays the whole of it: the smallest receiving address that covers it, else this wallet.
        // Never two together, which would show on chain that they have one owner.
        const need = value + fee;
        const held = (await receivingHeld(me.privateKey)).sort((x, y) => (x.balance < y.balance ? -1 : x.balance > y.balance ? 1 : 0));
        const one = held.find((a) => a.balance >= need);
        const bal = await tokenC.balanceOf(me.address);
        let signer = me;
        let name = T.fromMain;
        if (one && bal < need) {
          signer = one.wallet;
          name = addrName(one);
        } else if (bal < need) {
          const most = held.length ? held[held.length - 1].balance : 0n;
          throw new Error(most > bal ? T.noSingle(amt(most)) : T.shortBalance(amt(bal)));
        }
        const tx = await paySplit({ signer, payee: ethers.getAddress(to), total: need, ref: C.randomRef() });
        out.replaceChildren(msg(amt(value) + ' → ' + short(to), 'ok'), h('p', { class: 'note', 'data-sent-from': '' }, T.sentFrom(name)), txLink(tx));
      }))), out);
  }

  async function giftScreen() {
    const fee = await relayFee();
    const amountIn = h('input', { inputmode: 'decimal', placeholder: '500', 'aria-label': T.amount });
    const out = h('div');
    show(header(T.gift, home), h('label', {}, T.amount + '（' + token.symbol + '）', amountIn), msg(T.giftNote(amt(fee * 2n))),
      h('div', { class: 'stack' }, btn(T.makeLink, action(async () => {
        if (!/^\d+(\.\d+)?$/.test(amountIn.value.trim())) throw err('bad_amount');
        const value = ethers.parseUnits(amountIn.value.trim(), token.decimals);
        if (value <= 0n) throw err('bad_amount');
        const bal = await tokenC.balanceOf(me.address);
        if (bal < value + fee * 2n) throw new Error(T.shortBalance(amt(bal)));
        // the link's own key holds the amount plus the fee for claiming it, so the receiver gets exactly the amount
        const holder = ethers.Wallet.createRandom();
        store.gifts.push({ key: holder.privateKey, address: holder.address, from: me.address, amount: value.toString(), at: Math.floor(Date.now() / 1000) });
        save(); // saved before paying: the money is never in a key this wallet forgot
        await paySplit({ signer: me, payee: holder.address, total: value + fee * 2n, ref: C.randomRef() });
        const url = C.giftLink(location.href, holder.privateKey);
        const line = 'https://line.me/R/msg/text/?' + encodeURIComponent((ja ? `${amt(value)} を送ります。開いて受け取ってください。\n` : `Sending you ${amt(value)}. Open to claim.\n`) + url);
        out.replaceChildren(msg(T.giftReady, 'ok'), h('code', { class: 'full' }, url), h('div', { class: 'stack' }, btn(T.copy, (e) => copy(url, e.currentTarget), 'secondary'),
          h('a', { class: 'button secondary', href: line, target: '_blank', rel: 'noopener' }, T.shareLine)));
      }))), out);
  }

  function buyScreen() {
    show(header(T.buy, home), h('ol', { class: 'steps' }, T.buySteps.map((s) => h('li', {}, s))),
      h('div', { class: 'card' }, h('div', { class: 'label' }, T.address), h('code', { class: 'full' }, me.address), btn(T.copy, (e) => copy(me.address, e.currentTarget), 'secondary')),
      h('div', { class: 'stack' }, h('a', { class: 'button primary', href: cfg.buyUrl || 'https://jpyc.co.jp/', target: '_blank', rel: 'noopener' }, T.buyOpen)), msg(T.buyOr),
      h('div', { class: 'stack' }, btn(T.askLink, receiveScreen, 'secondary')));
  }

  const txLink = (tx) => (cfg.explorer ? h('a', { href: cfg.explorer + tx, target: '_blank', rel: 'noopener', class: 'note' }, tx.slice(0, 10) + '…') : h('p', { class: 'note' }, tx.slice(0, 10) + '…'));

  // ───────── Links people open ─────────
  async function claimScreen(key) {
    const holder = new ethers.Wallet(key);
    const [left, fee] = await Promise.all([tokenC.balanceOf(holder.address), relayFee()]);
    if (left <= fee) return show(header(T.claimTitle), msg(T.claimEmpty), btn(T.wallet, () => leave()));
    const intro = h('div', { class: 'card' }, h('div', { class: 'label' }, T.claimAmount), h('div', { class: 'balance' }, amt(left - fee)));
    if (!me) await unlockScreen(h('div', {}, intro, msg(T.claimNeedWallet)));
    show(header(T.claimTitle), intro, h('div', { class: 'stack' }, btn(T.claimDo, action(async () => {
      const tx = await paySplit({ signer: holder, payee: me.address, total: left, ref: C.randomRef() });
      show(header(T.claimTitle), msg(T.claimDone, 'ok'), txLink(tx), btn(T.wallet, () => leave()));
    }))));
  }

  async function payScreen(r) {
    const value = ethers.parseUnits(r.amount, token.decimals);
    const fee = await relayFee();
    if (value <= fee) return show(header(T.payTitle), msg(T.errors.bad_link));
    const intro = h('div', { class: 'card' }, h('div', { class: 'label' }, T.payTitle), h('div', { class: 'balance' }, amt(value)),
      r.memo ? h('div', {}, r.memo) : null, h('div', { class: 'note', style: 'word-break:break-all' }, T.payTo + '：' + r.to), h('div', { class: 'note' }, T.payFeeNote(amt(fee))));
    if (!me) await unlockScreen(intro);
    if (same(me.address, r.to)) return show(header(T.payTitle), intro, btn(T.wallet, () => leave()));
    show(header(T.payTitle), intro, h('div', { class: 'stack' }, btn(T.payDo, action(async () => {
      const bal = await tokenC.balanceOf(me.address);
      if (bal < value) throw new Error(T.shortBalance(amt(bal)));
      // each payment through one link needs its own nonce: the n-th from this payer
      let ref = C.randomRef();
      if (r.id) {
        const info = await relayInfo();
        for (let n = 0; n < 20; n++) {
          const cand = C.linkRef(r.id, n);
          if (!(await tokenC.authorizationState(me.address, C.splitNonce(r.to, cand, info.feeRecipient, fee)))) {
            ref = cand;
            break;
          }
        }
      }
      const tx = await paySplit({ signer: me, payee: r.to, total: value, ref });
      show(header(T.payTitle), intro, msg(T.payDone, 'ok'), txLink(tx), btn(T.wallet, () => leave()));
    }))));
  }

  const leave = () => {
    history.replaceState(null, '', location.pathname + location.search);
    home();
  };

  // ───────── Popup: a page asks for this wallet ─────────
  function popup() {
    if (!window.opener) return show(header(T.wallet), msg(T.popupOnly));
    let origin = null;
    const queue = [];
    let busy = false;
    const reply = (id, body) => window.opener && window.opener.postMessage(Object.assign({ ep: 'res', id }, body), origin);
    const fail = (code, message) => Object.assign(new Error(message), { rpc: code });
    const READS = new Set(['eth_blockNumber', 'eth_getBlockByNumber', 'eth_call', 'eth_getBalance', 'eth_getTransactionReceipt']);
    const waiting = () => show(header(T.wallet), h('p', { class: 'note' }, origin), h('div', { class: 'spinner', 'aria-label': '…' }));

    async function handle(req) {
      const params = Array.isArray(req.params) ? req.params : [];
      if (req.method === 'eth_chainId') return '0x' + Number(cfg.chainId).toString(16);
      if (READS.has(req.method)) return rpc.send(req.method, params);
      if (req.method === 'eth_accounts') return me ? [me.address] : [];
      // a window opened again for a signature: open the wallet first (the page connected earlier)
      const unlock = async () => {
        if (me) return;
        await new Promise((resolve, reject) => {
          unlockScreen(h('p', { class: 'request' }, T.connectTitle(origin)), () => reject(fail(4001, 'Rejected'))).then(resolve);
        });
      };
      if (req.method === 'eth_requestAccounts') {
        await unlock();
        waiting();
        return [me.address];
      }
      if (req.method === 'yenrail_receivingKey') {
        // the public half of this site's receiving branch: the site gives the payee a new address for every deal
        await unlock();
        return C.siteXpub(me.privateKey, origin);
      }
      if (req.method === 'personal_sign') {
        if (!me) throw fail(4100, 'Not connected');
        if (params[1] && !same(params[1], me.address)) throw fail(4100, T.errors.not_me);
        const d = C.describeMessage(params[0]);
        if (!d.ok) {
          show(header(T.wallet), h('p', { class: 'request' }, T.msgTitle(origin)), msg(T.errors[d.error] || d.error, 'error'));
          throw fail(4100, T.errors[d.error] || d.error);
        }
        await new Promise((resolve, reject) => {
          show(header(T.wallet), h('p', { class: 'request' }, T.msgTitle(origin)),
            h('div', { class: 'card' }, h('pre', { class: 'note', style: 'white-space:pre-wrap;word-break:break-all;margin:0' }, d.text), h('div', { class: 'note' }, T.msgNote)),
            h('div', { class: 'stack' }, btn(T.approve, () => resolve()), btn(T.reject, () => reject(fail(4001, 'Rejected')), 'secondary')));
        });
        const sig = await me.signMessage(d.text);
        show(header(T.wallet), msg(T.signed, 'ok'));
        setTimeout(() => window.close(), 700);
        return sig;
      }
      if (req.method === 'eth_signTypedData_v4') {
        await unlock();
        let shopFrom = null;
        const t0 = (() => {
          try {
            return typeof params[1] === 'string' ? JSON.parse(params[1]) : params[1];
          } catch (e) {
            return null;
          }
        })();
        if (t0 && t0.primaryType === 'TransferWithAuthorization' && t0.message && !same(t0.message.from, me.address)) {
          show(header(T.wallet), h('p', { class: 'note' }, T.looking), h('div', { class: 'spinner', 'aria-label': '…' }));
          await new Promise((r) => setTimeout(r, 30)); // let the screen paint before the keys are worked out
          shopFrom = shopWalletFor(t0.message.from);
        }
        // an escrow step signed by one of this site's receiving addresses (a deal's own address), not the main one
        let siteFrom = null;
        const target = t0 && t0.message && (t0.primaryType === 'Offer' ? t0.message.terms && t0.message.terms.payee : t0.primaryType === 'Action' ? t0.message.actor : null);
        if (target && !same(target, me.address)) {
          show(header(T.wallet), h('p', { class: 'note' }, T.looking), h('div', { class: 'spinner', 'aria-label': '…' }));
          await new Promise((r) => setTimeout(r, 30));
          siteFrom = siteWalletFor(origin, target, req.hint && req.hint.receiveIndex);
        }
        const d = C.describe(params[1], req.hint, cfg, me.address, (a) => (!!shopFrom && same(shopFrom.address, a)) || (!!siteFrom && same(siteFrom.address, a)));
        if (!d.ok) {
          show(header(T.wallet), h('p', { class: 'request' }, T.approveTitle(origin)), msg(T.errors[d.error] || d.error, 'error'));
          throw fail(4100, T.errors[d.error] || d.error);
        }
        if (d.kind === 'offer' || d.kind === 'action') {
          // what the action is about: the deal's amount and the other party, read from the chain (not from the page)
          let onChain = null;
          if (d.kind === 'action') {
            try {
              const deal = await new ethers.Contract(t0.domain.verifyingContract, ['function getDeal(uint256) view returns ((address payer,address payee,address feeRecipient,uint256 amount,uint256 fee,uint64 deliverBy,uint64 deliveredAt,uint32 reviewPeriod,uint32 revisionPeriod,uint8 rejectsLeft,uint8 status,bool disputed,address splitProposer,uint256 splitPayeeAmount,bytes32 ref,bytes32 deliveryHash))'], rpc).getDeal(d.id);
              if (Number(deal.status) !== 0) onChain = { amount: deal.amount, other: same(t0.message.actor, deal.payer) ? deal.payee : deal.payer };
            } catch (e) { /* shown as unread below */ }
          }
          await new Promise((resolve, reject) => {
            const rows = [];
            let title;
            if (d.kind === 'offer') {
              title = T.offerTitle(origin);
              rows.push(h('div', { class: 'label' }, T.received), h('div', { class: 'balance' }, amt(d.total - d.fee)));
              if (d.fee > 0n) rows.push(h('div', { class: 'note' }, T.breakdown + '：' + T.total + ' ' + amt(d.total) + '／' + T.feeTo + ' ' + amt(d.fee)));
              rows.push(h('div', { class: 'note', title: d.payer }, T.payer + '：' + d.payer));
              if (siteFrom) rows.push(h('div', { class: 'note', title: siteFrom.address }, T.dealAddr));
              rows.push(h('div', { class: 'note' }, T.deliverWithin + '：' + T.days(Math.round(d.deliverWithin / 86400)) + '・' + T.reviewPeriod + '：' + T.days(Math.round(d.reviewPeriod / 86400)) + '・' + T.rejects(d.rejects)));
              // without time to redo the work, a rejection after the delivery date lets the payer take the money back at once
              if (d.rejects > 0) rows.push(h('div', { class: 'note' }, T.revisionPeriod + '：' + T.days(Math.round(d.revisionPeriod / 86400))));
              rows.push(h('div', { class: 'note' }, T.offerNote));
            } else {
              title = T.actTitle(origin);
              rows.push(h('div', { class: 'label' }, T.deal + ' #' + d.id), h('div', { class: 'balance' }, T.acts[d.act] || d.act));
              if (onChain) rows.push(h('div', { class: 'note' }, T.dealAmount + '：' + amt(onChain.amount)), h('div', { class: 'note', style: 'word-break:break-all' }, T.otherParty + '：' + onChain.other));
              else rows.push(msg(T.dealUnread, 'error'));
              if (d.act === 'proposeSplit' || d.act === 'acceptSplit') rows.push(h('div', { class: 'note' }, T.splitArg + '：' + amt(d.arg)));
              if (d.act === 'extend') rows.push(h('div', { class: 'note' }, T.extendArg + '：' + when(Number(d.arg))));
            }
            rows.push(h('div', { class: 'note' }, T.validUntil + '：' + when(d.validBefore)));
            show(header(T.wallet), h('p', { class: 'request' }, title), h('div', { class: 'card' }, rows),
              h('div', { class: 'stack' }, btn(T.approve, () => resolve()), btn(T.reject, () => reject(fail(4001, 'Rejected')), 'secondary')));
          });
          const t = typeof params[1] === 'string' ? JSON.parse(params[1]) : params[1];
          const sig = await (siteFrom ? siteFrom.wallet : me).signTypedData(t.domain, d.signTypes, t.message);
          if (siteFrom) {
            // remember which sites gave this wallet deal addresses, to find their balances later
            store.sites = Array.from(new Set((store.sites || []).concat(origin)));
            save();
          }
          show(header(T.wallet), msg(T.signed, 'ok'));
          setTimeout(() => window.close(), 700);
          return sig;
        }
        if (d.kind === 'void') {
          await new Promise((resolve, reject) => {
            const rows = [h('div', { class: 'note' }, T.voidNote)];
            const was = store.signed.find((x) => same(x.nonce, d.nonce) && same(x.from, me.address));
            if (was) rows.unshift(h('div', { class: 'label' }, T.voidOf), h('div', { class: 'balance' }, amt(BigInt(was.total))), h('div', { class: 'note', title: was.payee || '' }, T.shop + '：' + (was.payee || was.origin)));
            show(header(T.wallet), h('p', { class: 'request' }, T.voidTitle(origin)), h('div', { class: 'card' }, rows),
              h('div', { class: 'stack' }, btn(T.approve, () => resolve()), btn(T.reject, () => reject(fail(4001, 'Rejected')), 'secondary')));
          });
          const t = typeof params[1] === 'string' ? JSON.parse(params[1]) : params[1];
          const sig = await me.signTypedData(t.domain, d.signTypes, t.message);
          store.signed = store.signed.filter((x) => !same(x.nonce, d.nonce));
          save();
          show(header(T.wallet), msg(T.signed, 'ok'));
          setTimeout(() => window.close(), 700);
          return sig;
        }
        if (d.kind === 'mandate' || d.kind === 'permit' || d.kind === 'cancel') {
          await new Promise((resolve, reject) => {
            const rows = [];
            let title = T.cancelTitle(origin);
            if (d.kind === 'mandate') {
              title = T.subTitle(origin);
              rows.push(h('div', { class: 'label' }, T.perPeriod), h('div', { class: 'balance' }, amt(d.total)));
              rows.push(h('div', {}, T.every(Math.round(d.interval / 86400)) + '・' + T.times(d.periods)));
              rows.push(h('div', { class: 'note', title: d.payee }, T.shop + '：' + d.payee));
              if (d.fee > 0n) rows.push(h('div', { class: 'note' }, T.breakdown + '：' + T.toShop + ' ' + amt(d.total - d.fee) + '／' + T.feeTo + ' ' + amt(d.fee)));
              rows.push(h('div', { class: 'note' }, T.subNote));
            } else if (d.kind === 'permit') {
              title = T.permitTitle(origin);
              rows.push(h('div', { class: 'label' }, T.permitCap), h('div', { class: 'balance' }, amt(d.total)));
              rows.push(h('div', { class: 'note' }, T.permitNote));
            } else {
              rows.push(h('div', { class: 'note' }, T.cancelNote));
            }
            rows.push(h('div', { class: 'note' }, T.validUntil + '：' + when(d.validBefore)));
            show(header(T.wallet), h('p', { class: 'request' }, title), h('div', { class: 'card' }, rows),
              h('div', { class: 'stack' }, btn(T.approve, () => resolve()), btn(T.reject, () => reject(fail(4001, 'Rejected')), 'secondary')));
          });
          const t = typeof params[1] === 'string' ? JSON.parse(params[1]) : params[1];
          const sig = await me.signTypedData(t.domain, d.signTypes, t.message);
          // the permit is followed by the mandate in the same window: keep it open for that
          if (d.kind === 'permit') waiting();
          else {
            show(header(T.wallet), msg(T.signed, 'ok'));
            setTimeout(() => window.close(), 700);
          }
          return sig;
        }
        if (d.kind === 'transfer' && d.fromShop) {
          const held = await tokenC.balanceOf(d.from);
          await new Promise((resolve, reject) => {
            const rows = [h('div', { class: 'label' }, T.sendAmount), h('div', { class: 'balance' }, amt(d.total)),
              h('div', { class: 'note', title: d.to }, T.sendTo + '：' + d.to),
              h('div', { class: 'note', title: d.from }, T.sendFrom + '：' + (shopFrom.range ? T.subAddr(shopFrom.index) : T.orderAddr(shopFrom.index)) + '（' + short(d.from) + '・' + T.balance + ' ' + amt(held) + '）'),
              h('div', { class: 'note' }, T.fromShop), h('div', { class: 'note' }, T.outNote), h('div', { class: 'note' }, T.validUntil + '：' + when(d.validBefore))];
            show(header(T.wallet), h('p', { class: 'request' }, T.refundTitle(origin)), h('div', { class: 'card' }, rows),
              h('div', { class: 'stack' }, btn(T.approve, () => resolve()), btn(T.reject, () => reject(fail(4001, 'Rejected')), 'secondary')));
          });
          const sig = await shopFrom.wallet.signTypedData(t0.domain, { TransferWithAuthorization: C.TYPES.TransferWithAuthorization }, t0.message);
          show(header(T.wallet), msg(T.signed, 'ok'));
          setTimeout(() => window.close(), 700);
          return sig;
        }
        const bal = await tokenC.balanceOf(me.address);
        // the part of the fee the contract keeps however the deal ends, read from the contract (0 where it has none)
        const kept = d.kind === 'escrow_pay' ? await new ethers.Contract(d.escrow, ['function projectFee() view returns (uint256)'], rpc).projectFee().catch(() => 0n) : 0n;
        await new Promise((resolve, reject) => {
          const rows = [h('div', { class: 'label' }, T.total), h('div', { class: 'balance' }, amt(d.total))];
          if (d.memo) rows.push(h('div', {}, T.shopMemo + '：' + d.memo));
          rows.push(h('div', { class: 'note', title: d.payee }, T.shop + '：' + d.payee));
          if ((d.kind === 'split' || d.kind === 'escrow_pay') && d.fee > 0n) rows.push(h('div', { class: 'note' }, T.breakdown + '：' + T.toShop + ' ' + amt(d.total - d.fee) + '／' + T.feeTo + ' ' + amt(d.fee)));
          rows.push(h('div', { class: 'note' }, d.kind === 'split' ? T.verified : d.kind === 'escrow_pay' ? T.escrowNote : T.directNote));
          if (kept > 0n) rows.push(h('div', { class: 'note' }, T.feeKept(amt(kept))));
          rows.push(h('div', { class: 'note' }, T.validUntil + '：' + when(d.validBefore)));
          rows.push(h('div', { class: 'note' }, T.balance + '：' + amt(bal)));
          show(header(T.wallet), h('p', { class: 'request' }, d.kind === 'escrow_pay' ? T.dealPayTitle(origin) : T.approveTitle(origin)), h('div', { class: 'card' }, rows),
            d.ahead || bal < d.total ? msg(T.aheadNote) : null,
            h('div', { class: 'stack' }, btn(T.approve, () => resolve()), btn(T.reject, () => reject(fail(4001, 'Rejected')), 'secondary')));
        });
        const t = typeof params[1] === 'string' ? JSON.parse(params[1]) : params[1];
        // signed with the standard fields, whatever the page sent (describe() refused anything else)
        const sig = await me.signTypedData(t.domain, { [t.primaryType]: C.TYPES[t.primaryType] }, t.message);
        store.signed.push({ token: d.token.address, from: me.address, nonce: d.nonce, total: d.total.toString(), payee: d.payee, origin, memo: d.memo, validBefore: d.validBefore, at: Math.floor(Date.now() / 1000) });
        save();
        show(header(T.wallet), msg(T.signed, 'ok'));
        setTimeout(() => window.close(), 700);
        return sig;
      }
      throw fail(4200, 'Unsupported method');
    }
    async function pump() {
      if (busy) return;
      const req = queue.shift();
      if (!req) return;
      busy = true;
      try {
        reply(req.id, { result: await handle(req) });
      } catch (e) {
        if (e && e.rpc === 4001) show(header(T.wallet), msg(T.errors.cancelled));
        reply(req.id, { error: { code: (e && e.rpc) || 4100, message: (e && e.message) || String(e) } });
      }
      busy = false;
      pump();
    }
    window.addEventListener('message', (e) => {
      if (e.source !== window.opener || !e.data || e.data.ep !== 'req' || typeof e.data.method !== 'string') return;
      if (origin && e.origin !== origin) return; // one page per popup
      origin = origin || e.origin;
      queue.push(e.data);
      pump();
    });
    show(header(T.wallet), h('div', { class: 'spinner', 'aria-label': '…' }));
    window.opener.postMessage({ ep: 'ready' }, '*');
  }

  // ───────── Start ─────────
  const r = C.route(location.hash);
  try {
    if (r.name === 'popup') popup();
    else if (r.name === 'claim') await claimScreen(r.key);
    else if (r.name === 'pay') await payScreen(r);
    else if (r.name === 'bad_link') show(header(T.wallet), msg(T.errors.bad_link, 'error'), btn(T.wallet, () => leave()));
    else await home();
  } catch (e) {
    show(header(T.wallet), msg((e && e.message) || String(e), 'error'), btn(T.wallet, () => leave()));
  }
})();
