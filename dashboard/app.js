// The shop's dashboard: a template that uses only the shop's API (<mount>/v1/*, docs/API.md). Copy it, change it, or
// write your own with the same calls. Served by server/checkout.cjs at <mount>/dashboard when apiKey is set.
// Plain DOM, no libraries. Every value from the server is put in the page as text, never as HTML.
//
// A host can add to it without changing this file, by setting window.YenrailDashboard before it loads (the hosted
// console does, in console/console.js):
//   session: true          sign-in is the host's: no key is asked for, requests carry the browser's cookies
//   headers()              more request headers (for example which account)
//   ready                  a promise; the dashboard starts when it settles (the host signs the person in first)
//   views: [{ key, label: { ja, en }, render(ctx), fetch(ctx) }]   more pages, after the built-in ones (read when ready settles)
//   fetch(ctx)             more data for every page ({ name: () => promise }), in ctx.state.data
//   side(ctx), banner(ctx) a node under the shop's name, and one above every page
//   strings: { ja, en }    replaces any of the texts below
//   view                   the page to start on
//   logout(), onSignedOut(), onLapsed()
//   provider               the wallet that signs refunds and redemptions (EIP-1193; default window.ethereum)
(function () {
  'use strict';
  const X = window.YenrailDashboard || {};
  const LANG = (new URLSearchParams(location.search).get('lang') || navigator.language || 'en').toLowerCase().startsWith('ja') ? 'ja' : 'en';
  const LOCALE = LANG === 'ja' ? 'ja-JP' : 'en-US';
  const TZ = (Intl.DateTimeFormat().resolvedOptions().timeZone) || 'UTC';
  const STR = {
    ja: {
      title: '管理画面', shop: 'お店',
      login: { title: 'お店の管理画面', key: 'API の鍵', open: '開く', note: '鍵はサーバーの設定（apiKey か readKey）にあります。', wrong: '鍵が違います。' },
      nav: { home: 'ホーム', payments: '支払い', customers: '顧客', links: '支払いリンク', refunds: '返金', yen: '円に戻す', events: 'イベント', api: 'API' },
      act: {
        status: { open: '署名待ち', refunded: '返金済み', sent: '送金済み', expired: '期限切れ', cancelled: '取り消し' },
        sign: 'ウォレットで署名して送る', passkey: 'パスキーの財布で署名して送る', popupBlocked: '財布の窓が開けませんでした。このサイトのポップアップを許可してください。', signing: 'ウォレットの画面で確かめてください', cancel: '取り消す', close: '閉じる',
        to: '送り先', from: '送り元', amount: '金額', reason: '理由', expires: '署名の期限', deadline: 'JPYC EX の期日', reference: '予約番号', tx: '取引',
        other: 'ほかの送り方', cmdRefund: '回復フレーズがあるパソコンで（注文ごとのアドレスの時）:', cmdRedeem: '登録したウォレットの鍵のファイルがあるパソコンで:',
        manual: '自分で送った取引を記録する', manualRefund: '同じ額を同じ送り先へ送った取引なら、どの財布から送ってもかまいません。', manualRedeem: '登録したウォレットから、同じ数量を期日までに送った取引だけが認められます。',
        txIn: '取引のハッシュ（0x…）', record: '記録する', done: '送りました。チェーンに記録されました。',
        wrongWallet: (a, from) => `つないだウォレット（${a}）は送り元（${from}）ではありません。送り元のウォレットに切り替えるか、ほかの送り方を使ってください。`,
        noWallet: 'このブラウザにウォレットが見つかりません。ほかの送り方を使ってください。', wrongChain: (id) => `ウォレットのネットワークを chainId ${id} に切り替えてください。`, refused: 'ウォレットで断られました。',
      },
      ev: {
        intro: 'お店に送った知らせ（Webhook）の記録です。届かなかった知らせは、サーバーが止まっても記録に残り、間を空けて送り直します（10 秒・1 分・5 分・30 分・2 時間）。',
        type: '種類', deliveries: '届き方', when: '日時', none: 'まだありません', all: 'すべて',
        st: { ok: '届いた', pending: '送り直し待ち', failed: '届かなかった' }, noHooks: '送り先がありません（記録だけ）',
        resend: 'もう一度送る', resent: '送りました', attempts: (n) => `${n} 回`, next: '次の送り', last: '最後の答え', url: '送り先',
        readOnly: '読むだけの鍵では送り直せません。',
      },
      rf: {
        intro: '返金は、お店のウォレットから支払った人への送金です。サーバーはお金を動かす鍵を持たず、送金の下書きだけを作ります。署名はお店のウォレットでします。署名されない返金は 7 日で期限切れになります。',
        make: '返金する', left: (a) => `返金できる残り ${a}`, refunded: (a) => `返金済み ${a}`, create: '返金を作る', reasonPh: '例: 注文の取り消し', none: 'まだ返金はありません',
        readOnly: 'この鍵は読むだけです。返金は apiKey で開いてください。', payment: '支払い',
      },
      yen: {
        intro: 'JPYC は、JPYC 社の JPYC EX で 1 JPYC を 1 円として円に戻せます（償還）。この画面は、予約したとおりの送金を作り、登録したウォレットで署名して送るためのものです。円や銀行口座には触りません。',
        wallet: '登録したウォレット', balance: 'ウォレットの残高', booked: '予約して未送金', available: '円に戻せる額',
        elsewhere: (a) => `ほかの受け取りアドレスに ${a} あります。npx yenrail sweep でこのウォレットへ移すと、円に戻せます。`,
        steps: ['JPYC EX にログインして、償還を予約する（数量は円に戻せる額まで・1 回 3,000 円から）', '予約の画面に出た送金先・数量・期日を下に入れる', '登録したウォレットで署名して送る。届くと、JPYC EX が登録した銀行口座へ円を振り込みます'],
        open: 'JPYC EX を開く', to: '送金先（予約の画面のアドレス）', amount: '数量（円・整数）', deadline: '期日', reference: '予約番号（なくても可）', create: '送金を作る', none: 'まだありません',
        readOnly: 'この鍵は読むだけです。送金を作るには apiKey で開いてください。', check: '予約の画面と、送金先・数量・期日が同じかを確かめてから署名してください。',
      },
      test: 'テスト環境', testNote: '本物のお金は動きません', logout: 'ログアウト', readOnly: '読むだけの鍵',
      period: { today: '今日', d7: '7 日', d30: '30 日', all: '全期間' },
      prev: { today: '昨日の同じ時刻まで', d7: '前の 7 日', d30: '前の 30 日' },
      vs: (label, pct) => `${label}より ${pct}`,
      balance: 'お店の残高', balanceNote: '支払いはその場でこのウォレットに入ります。入金を待つ日はありません。',
      waiting: (a, n) => `署名済みで入金待ち ${a}（${n} 件）`,
      gross: '売上', net: '受け取った額', fee: '手数料', countLabel: '支払いの件数', avg: '平均単価', customersLabel: '顧客', freshLabel: '初めての顧客',
      chart: { hour: '時間ごとの売上', day: '日ごとの売上', week: '週ごとの売上', month: '月ごとの売上' },
      chartAria: (label, total) => `${label}。合計 ${total}`,
      nPay: (n) => `${n} 件`,
      recent: '最近の支払い', seeAll: 'すべて見る',
      status: { all: 'すべて', paid: '支払い済み', reserved: '入金待ち', open: '未払い', expired: '期限切れ' },
      cols: { amount: '金額', status: '状態', desc: '説明', payer: '支払った人', date: '日時', customer: '支払った人', count: '件数', total: '合計', last: '最後の支払い', memo: '説明', times: '支払い', created: '作成日' },
      search: '注文番号・説明・アドレス・取引で探す',
      csv: 'CSV で保存', more: 'もっと見る', none: 'まだありません', noMatch: '当てはまる支払いはありません',
      kinds: { invoice: '請求', link: '支払いリンク', other: 'このサーバーの外で作られた支払い' },
      d: {
        close: '閉じる', timeline: '流れ', created: '請求を作成', linkMade: '支払いリンクを作成', reserved: '買う人が署名（JPYC の到着待ち）', paid: '支払い', expired: '期限切れ', expires: '期限',
        info: '詳細', memo: '説明', order: '注文番号', invoice: '請求 ID', link: '支払いリンク', payer: '支払った人', tx: '取引', block: 'ブロック', ref: '参照', kind: '種類', id: 'ID',
        chainNote: 'この支払いはチェーンに記録されていて、誰でも確かめられます。', reservedNote: '買う人のウォレットに JPYC が届くと、自動で支払われます。', explorer: '記録を見る',
      },
      copy: 'コピー', copied: 'コピーしました', open: '開く',
      linksIntro: 'リンクを開いた人が、パスキーで支払えます。お店のページやサーバーの処理は要りません。',
      linkAmount: '金額', linkMemo: '説明（払う人に見えます）', linkCreate: '作成', linkMade: 'リンクを作りました', linksOff: 'サーバーの設定に walletUrl を足すと作れます。',
      linkFeeNote: '支払いのたびに、中継の手数料が金額から引かれます。', times: (n) => `${n} 回`, readOnlyNote: 'この鍵は読むだけです。作るには apiKey で開きます。',
      api: {
        intro: 'この画面の数字は、すべてこの API から読んでいます。同じ鍵で、自分の画面・表計算・通知・ほかのサービスとのつなぎを作れます。',
        base: 'API の場所', keyNote: '鍵はこの画面を開いた鍵と同じです。例の $KEY に入れて使います。読むだけの鍵は readKey で作れます。説明は docs/API.md にあります。',
        examples: '例', exToday: '今日の売上（時間ごと）', exPaid: '支払い済みの最近 10 件', exLink: '支払いリンクを作る', exCsv: 'CSV で保存', exInvoice: '請求を作る（Node 以外のサーバーから）',
        hooks: 'Webhook', hooksOff: 'サーバーの設定（webhooks）に送り先を足すと、支払いのたびに署名つきの知らせが届きます。',
        hooksOn: (n) => `送り先 ${n} か所。支払い済み（payment.paid）と入金待ち（payment.reserved）を送ります。`,
        test: 'テスト送信', ok: (s) => `届きました（${s}）`, ng: (e) => `届きませんでした（${e}）`,
      },
      updated: (t) => `更新 ${t}`, network: 'サーバーにつながりません。表示は前の内容です。', server: 'サーバーのエラーです。', loading: '読み込み中',
    },
    en: {
      title: 'Dashboard', shop: 'Shop',
      login: { title: 'Shop dashboard', key: 'API key', open: 'Open', note: 'The key is in the server settings (apiKey or readKey).', wrong: 'Wrong key.' },
      nav: { home: 'Home', payments: 'Payments', customers: 'Customers', links: 'Payment links', refunds: 'Refunds', yen: 'Back to yen', events: 'Events', api: 'API' },
      act: {
        status: { open: 'Waiting for signature', refunded: 'Refunded', sent: 'Sent', expired: 'Expired', cancelled: 'Cancelled' },
        sign: 'Sign and send with wallet', passkey: 'Sign and send with the passkey wallet', popupBlocked: 'The wallet window was blocked. Allow pop-ups for this site.', signing: 'Check the request in your wallet', cancel: 'Cancel', close: 'Close',
        to: 'To', from: 'From', amount: 'Amount', reason: 'Reason', expires: 'Sign by', deadline: 'JPYC EX deadline', reference: 'Booking number', tx: 'Transaction',
        other: 'Other ways to send', cmdRefund: 'On the computer that has the recovery phrase (an address per order):', cmdRedeem: 'On the computer that has the registered wallet\'s key file:',
        manual: 'Record a transfer you sent yourself', manualRefund: 'Any wallet of yours may send it: the same amount to the same address.', manualRedeem: 'Only a transfer from the registered wallet, of the booked quantity, before the deadline counts.',
        txIn: 'Transaction hash (0x…)', record: 'Record', done: 'Sent. It is recorded on chain.',
        wrongWallet: (a, from) => `The connected wallet (${a}) is not the sender (${from}). Switch to that wallet, or use another way to send.`,
        noWallet: 'No wallet found in this browser. Use another way to send.', wrongChain: (id) => `Switch the wallet to chainId ${id}.`, refused: 'The wallet declined.',
      },
      ev: {
        intro: 'The notices (webhooks) sent to the shop. One that did not arrive stays in the log across restarts and is tried again after 10 s, 1 min, 5 min, 30 min and 2 h.',
        type: 'Type', deliveries: 'Delivery', when: 'Date', none: 'Nothing yet', all: 'All',
        st: { ok: 'Delivered', pending: 'Retrying', failed: 'Not delivered' }, noHooks: 'No endpoint (logged only)',
        resend: 'Send again', resent: 'Sent', attempts: (n) => `${n} tr${n === 1 ? 'y' : 'ies'}`, next: 'Next try', last: 'Last answer', url: 'Endpoint',
        readOnly: 'A read-only key cannot send again.',
      },
      rf: {
        intro: 'A refund is a transfer from the shop\'s wallet back to the payer. The server holds no key that moves money; it only prepares the transfer, and the shop\'s wallet signs it. A refund not signed in 7 days expires.',
        make: 'Refund', left: (a) => `${a} left to refund`, refunded: (a) => `Refunded ${a}`, create: 'Prepare refund', reasonPh: 'e.g. order cancelled', none: 'No refunds yet',
        readOnly: 'This key can only read. Open the dashboard with the apiKey to refund.', payment: 'Payment',
      },
      yen: {
        intro: 'JPYC Inc.\'s JPYC EX takes JPYC back for yen, 1 JPYC = 1 yen (redemption). This page prepares the exact transfer a booking asks for; the registered wallet signs and sends it. It never touches yen or a bank account.',
        wallet: 'Registered wallet', balance: 'Wallet balance', booked: 'Booked, not sent', available: 'Can go back to yen',
        elsewhere: (a) => `${a} waits in the shop's other receiving addresses. Move it here with npx yenrail sweep to redeem it.`,
        steps: ['Sign in to JPYC EX and book a redemption (up to what can go back to yen; 3,000 yen at least)', 'Enter the address, quantity and deadline the booking shows', 'Sign and send with the registered wallet. When it arrives, JPYC EX pays yen to your registered bank account'],
        open: 'Open JPYC EX', to: 'Send to (the address the booking shows)', amount: 'Quantity (whole yen)', deadline: 'Deadline', reference: 'Booking number (optional)', create: 'Prepare transfer', none: 'Nothing yet',
        readOnly: 'This key can only read. Open the dashboard with the apiKey to prepare a transfer.', check: 'Before signing, check that the address, quantity and deadline match the booking.',
      },
      test: 'Test mode', testNote: 'No real money moves', logout: 'Log out', readOnly: 'Read-only key',
      period: { today: 'Today', d7: '7 days', d30: '30 days', all: 'All time' },
      prev: { today: 'yesterday at this time', d7: 'previous 7 days', d30: 'previous 30 days' },
      vs: (label, pct) => `${pct} vs ${label}`,
      balance: 'Balance', balanceNote: 'Payments land in this wallet as they are made. There is no payout schedule.',
      waiting: (a, n) => `Signed, waiting for funds: ${a} (${n})`,
      gross: 'Gross volume', net: 'Net received', fee: 'Fees', countLabel: 'Payments', avg: 'Average payment', customersLabel: 'Customers', freshLabel: 'New customers',
      chart: { hour: 'Volume by hour', day: 'Volume by day', week: 'Volume by week', month: 'Volume by month' },
      chartAria: (label, total) => `${label}. Total ${total}`,
      nPay: (n) => `${n} payment${n === 1 ? '' : 's'}`,
      recent: 'Recent payments', seeAll: 'View all',
      status: { all: 'All', paid: 'Paid', reserved: 'Awaiting funds', open: 'Unpaid', expired: 'Expired' },
      cols: { amount: 'Amount', status: 'Status', desc: 'Description', payer: 'Payer', date: 'Date', customer: 'Payer', count: 'Payments', total: 'Total', last: 'Last payment', memo: 'Description', times: 'Paid', created: 'Created' },
      search: 'Search order, description, address or transaction',
      csv: 'Export CSV', more: 'Show more', none: 'Nothing yet', noMatch: 'No matching payments',
      kinds: { invoice: 'Invoice', link: 'Payment link', other: 'Made outside this server' },
      d: {
        close: 'Close', timeline: 'Timeline', created: 'Invoice created', linkMade: 'Payment link created', reserved: 'Buyer signed (waiting for funds)', paid: 'Paid', expired: 'Expired', expires: 'Expires',
        info: 'Details', memo: 'Description', order: 'Order', invoice: 'Invoice ID', link: 'Payment link', payer: 'Payer', tx: 'Transaction', block: 'Block', ref: 'Reference', kind: 'Type', id: 'ID',
        chainNote: 'This payment is recorded on chain. Anyone can verify it.', reservedNote: 'It is paid automatically when the funds reach the buyer\'s wallet.', explorer: 'View record',
      },
      copy: 'Copy', copied: 'Copied', open: 'Open',
      linksIntro: 'Whoever opens the link pays with a passkey. No page or server code of yours is involved.',
      linkAmount: 'Amount', linkMemo: 'Description (the payer sees it)', linkCreate: 'Create', linkMade: 'Link created', linksOff: 'Add walletUrl to the server settings to make links.',
      linkFeeNote: 'Each payment pays the relay\'s fee out of the amount.', times: (n) => `${n}×`, readOnlyNote: 'This key can only read. Open the dashboard with the apiKey to make links.',
      api: {
        intro: 'Every number on this dashboard comes from this API. With the same key you can build your own screens, spreadsheets, alerts and connections to other services.',
        base: 'API base URL', keyNote: 'The key is the one you opened this dashboard with; put it in $KEY. A read-only key is set with readKey. The reference is docs/API.md.',
        examples: 'Examples', exToday: 'Today\'s volume by hour', exPaid: 'The last 10 paid payments', exLink: 'Make a payment link', exCsv: 'Export CSV', exInvoice: 'Make an invoice (from a server that is not Node)',
        hooks: 'Webhooks', hooksOff: 'Add endpoints to the server settings (webhooks) to get a signed notice for every payment.',
        hooksOn: (n) => `${n} endpoint${n === 1 ? '' : 's'}. Sends payment.paid and payment.reserved.`,
        test: 'Send test', ok: (s) => `Delivered (${s})`, ng: (e) => `Not delivered (${e})`,
      },
      updated: (t) => `Updated ${t}`, network: 'Cannot reach the server. Showing the last data.', server: 'Server error.', loading: 'Loading',
    },
  };
  const merge = (a, b) => {
    for (const [k, v] of Object.entries(b || {})) a[k] = v && typeof v === 'object' && !Array.isArray(v) && typeof a[k] === 'object' ? merge(Object.assign({}, a[k]), v) : v;
    return a;
  };
  if (X.strings) for (const l of Object.keys(STR)) merge(STR[l], X.strings[l]);
  const T = STR[LANG];
  document.documentElement.lang = LANG;
  document.title = T.title;

  const BASE = location.pathname.replace(/\/dashboard\/?$/, '').replace(/\/+$/, ''); // '' when served at the root
  const API = BASE + '/v1';
  const KEY_NAME = 'yenrail.dashboard:' + location.host + BASE;
  const STATUSES = ['paid', 'reserved', 'open', 'expired'];
  const PAGE = 50;
  const state = {
    key: null, shop: null, data: {}, raw: null, err: null, loginErr: null,
    view: 'home', period: 'd30', status: 'all', q: '', payWant: PAGE, custWant: PAGE,
    detail: null, made: null, form: { amount: '', memo: '' }, act: null, actMsg: null, actBusy: false, refunding: false, evOpen: null, evMsg: null,
    rform: { amount: '', reason: '' }, yform: { to: '', amount: '', deadline: '', reference: '' }, txIn: '', hookResults: null, updated: 0, busy: false, again: false, seen: new Set(), fresh: new Set(),
  };

  // ───────── DOM ─────────
  function h(tag, attrs, ...kids) {
    const el = document.createElement(tag);
    for (const [k, v] of Object.entries(attrs || {})) {
      if (v == null || v === false) continue;
      if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
      else if (k === 'class') el.className = v;
      else el.setAttribute(k, v === true ? '' : v);
    }
    for (const c of kids.flat(Infinity)) if (c != null && c !== false) el.append(c instanceof Node ? c : String(c));
    return el;
  }
  const SVG = 'http://www.w3.org/2000/svg';
  function sv(tag, attrs) {
    const el = document.createElementNS(SVG, tag);
    for (const [k, v] of Object.entries(attrs || {})) if (v != null) el.setAttribute(k, v);
    return el;
  }
  function copyBtn(text) {
    const b = h('button', { class: 'copy', type: 'button', onclick: async (e) => {
      e.stopPropagation();
      try {
        await navigator.clipboard.writeText(text);
        b.textContent = T.copied;
        setTimeout(() => (b.textContent = T.copy), 1500);
      } catch (err) { /* clipboard refused: the text is on screen */ }
    } }, T.copy);
    return b;
  }

  // ───────── Numbers and dates ─────────
  // The API gives amounts as decimal strings ("1200", "0.5"); they are turned into whole units of the token for exact sums.
  const dec = () => state.shop.decimals;
  const sym = () => state.shop.currency;
  function toRaw(s) {
    const str = String(s == null ? '0' : s);
    const neg = str.startsWith('-');
    const [i, f = ''] = (neg ? str.slice(1) : str).split('.');
    const v = BigInt((i || '0') + f.padEnd(dec(), '0').slice(0, dec()));
    return neg ? -v : v;
  }
  function plain(v) {
    const p = 10n ** BigInt(dec());
    const a = v < 0n ? -v : v;
    const f = (a % p).toString().padStart(dec(), '0').replace(/0+$/, '');
    return (v < 0n ? '-' : '') + (a / p).toString() + (f ? '.' + f : '');
  }
  function fmt(v, maxFrac) {
    const p = 10n ** BigInt(dec());
    const keep = Math.min(maxFrac == null ? 6 : maxFrac, dec());
    let a = v < 0n ? -v : v;
    if (keep < dec()) {
      const unit = 10n ** BigInt(dec() - keep);
      a = ((a + unit / 2n) / unit) * unit; // round half up to `keep` digits
    }
    const f = (a % p).toString().padStart(dec(), '0').slice(0, keep).replace(/0+$/, '');
    return (v < 0n ? '−' : '') + (a / p).toLocaleString(LOCALE) + (f ? '.' + f : '');
  }
  const amt = (v, maxFrac) => fmt(v, maxFrac) + ' ' + sym();
  const money = (s, maxFrac) => amt(toRaw(s), maxFrac);
  const avgFrac = () => (sym() === 'JPYC' ? 0 : 2); // an average in yen reads best as whole yen
  const num = (v) => Number(plain(v));
  const compact = new Intl.NumberFormat(LOCALE, { notation: 'compact', maximumFractionDigits: 1 });
  const readable = (url) => {
    try {
      return decodeURI(url); // shown for reading; the copy button copies the link as it is
    } catch (e) {
      return url;
    }
  };
  const short = (a) => (a ? a.slice(0, 6) + '…' + a.slice(-4) : '—');
  const pad = (n) => String(n).padStart(2, '0');
  function when(t) {
    const d = new Date(t);
    const sameYear = d.getFullYear() === new Date().getFullYear();
    return new Intl.DateTimeFormat(LOCALE, { year: sameYear ? undefined : 'numeric', month: LANG === 'ja' ? 'numeric' : 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' }).format(d);
  }
  const at = (p) => p.paidAt || p.reservedAt || p.createdAt;
  const startOfDay = (t) => {
    const d = new Date(t);
    d.setHours(0, 0, 0, 0);
    return d.getTime();
  };
  const addDays = (t, n) => {
    const d = new Date(t);
    d.setDate(d.getDate() + n);
    return d.getTime();
  };

  // ───────── The API ─────────
  const qs = (o) => {
    const p = new URLSearchParams();
    for (const [k, v] of Object.entries(o || {})) if (v != null && v !== '') p.set(k, v);
    const s = p.toString();
    return s ? '?' + s : '';
  };
  async function call(path, opts = {}) {
    const r = await fetch(API + path, {
      method: opts.method || 'GET', cache: 'no-store', body: opts.body ? JSON.stringify(opts.body) : undefined, credentials: X.session ? 'same-origin' : 'omit',
      headers: Object.assign(X.session ? {} : { authorization: 'Bearer ' + state.key }, X.headers ? X.headers() : {}, opts.body ? { 'content-type': 'application/json' } : {}),
    });
    if (r.status === 401) throw Object.assign(new Error(T.login.wrong), { auth: true });
    if (r.status === 402) throw Object.assign(new Error(T.server), { lapsed: true });
    if (!r.ok) {
      let message = T.server;
      try {
        message = (await r.json()).error.message || message;
      } catch (e) { /* not JSON */ }
      throw Object.assign(new Error(message), { server: true });
    }
    return opts.blob ? r.blob() : r.json();
  }
  // a list read page by page (startingAfter) until it holds `want` items
  async function upTo(path, params, want) {
    let first = null;
    let data = [];
    let next = null;
    do {
      const j = await call(path + qs(Object.assign({}, params, { limit: Math.min(100, want - data.length), startingAfter: next })));
      first = first || j;
      data = data.concat(j.data);
      next = j.next;
    } while (next && data.length < want);
    return Object.assign({}, first, { data, hasMore: !!next, next });
  }

  // the window of each period, and the same window one period back
  function range(period) {
    const now = Date.now();
    const today = startOfDay(now);
    const end = addDays(today, 1);
    if (period === 'today') return { from: today, to: end, by: 'hour', prevFrom: addDays(today, -1), prevTo: addDays(now, -1) };
    if (period === 'd7' || period === 'd30') {
      const n = period === 'd7' ? 7 : 30;
      const from = addDays(today, -(n - 1));
      return { from, to: end, by: 'day', prevFrom: addDays(from, -n), prevTo: addDays(now, -n) };
    }
    return { from: null, to: null, by: 'auto', prevFrom: null, prevTo: null };
  }

  // what the current view shows, as API calls
  function fetches() {
    const f = { shop: () => call('/shop') };
    if (state.view === 'home') {
      const r = range(state.period);
      f.cur = () => call('/summary' + qs({ from: r.from, to: r.to, by: r.by, tz: TZ }));
      if (r.prevFrom != null) f.prev = () => call('/summary' + qs({ from: r.prevFrom, to: r.prevTo, tz: TZ }));
      if (state.period !== 'today') {
        const t = range('today');
        f.today = () => call('/summary' + qs({ from: t.from, to: t.to, tz: TZ }));
      }
      f.recent = () => call('/payments?limit=6');
    }
    if (state.view === 'payments') f.pay = () => upTo('/payments', { status: state.status === 'all' ? null : state.status, q: state.q.trim() }, state.payWant);
    if (state.view === 'customers') f.cust = () => upTo('/customers', {}, state.custWant);
    if (state.view === 'links') f.links = () => call('/links');
    if (state.view === 'refunds') f.refunds = () => call('/refunds?limit=50');
    if (state.view === 'events') f.events = () => call('/events?limit=50');
    if (state.view === 'yen') {
      f.redeemable = () => call('/redeemable');
      f.rdms = () => call('/redemptions?limit=50');
    }
    if (state.act) f.act = () => call('/' + state.act.kind + '/' + encodeURIComponent(state.act.id));
    if (state.detail) f.detail = () => call('/payments/' + encodeURIComponent(state.detail));
    const ext = extViews.find((v) => v.key === state.view);
    if (ext && ext.fetch) Object.assign(f, ext.fetch(ctx()));
    if (X.fetch) Object.assign(f, X.fetch(ctx()));
    return f;
  }

  async function load() {
    if (!state.key) return;
    if (state.busy) {
      state.again = true;
      return;
    }
    state.busy = true;
    const started = Date.now();
    try {
      const f = fetches();
      const names = Object.keys(f);
      const values = await Promise.all(names.map((n) => f[n]().catch((e) => (n === 'detail' && !e.auth ? null : Promise.reject(e)))));
      const data = {};
      names.forEach((n, i) => (data[n] = values[i]));
      state.updated = Date.now();
      const text = JSON.stringify([state.view, state.period, state.status, state.q, data]);
      if (text === state.raw && !state.err) {
        // nothing changed: keep the page as it is (focus, hover, scroll), only the time of the look moves
        const u = document.querySelector('.updated');
        if (u) u.textContent = stamp();
        return;
      }
      state.raw = text;
      state.shop = data.shop;
      // a payment paid since the last look, and recently, is marked for a moment
      for (const p of [].concat(data.recent ? data.recent.data : [], data.pay ? data.pay.data : [])) {
        if (p.status !== 'paid') continue;
        if (state.seen.size && !state.seen.has(p.id) && Date.parse(p.paidAt) > started - 120000) state.fresh.add(p.id);
        state.seen.add(p.id);
      }
      state.data = data;
      if (state.detail && !data.detail) state.detail = null;
      if (state.act && data.act) state.act.f = data.act;
      state.err = null;
    } catch (e) {
      if (e.auth) return signedOut();
      if (e.lapsed && X.onLapsed) return X.onLapsed();
      state.err = e.server ? e.message : T.network;
    } finally {
      state.busy = false;
      if (state.again) {
        state.again = false;
        setTimeout(load, 0);
      }
    }
    render();
    if (state.fresh.size) setTimeout(() => state.fresh.clear(), 5000);
  }
  const signedOut = () => (X.session ? X.onSignedOut && X.onSignedOut() : logout(T.login.wrong));
  function logout(message) {
    if (X.logout) return X.logout();
    localStorage.removeItem(KEY_NAME);
    Object.assign(state, { key: null, shop: null, data: {}, raw: null, detail: null, seen: new Set(), loginErr: message || null });
    render();
  }

  // ───────── Chart: one series of bars, with a tooltip on every bar ─────────
  const pct = (cur, prev) => {
    if (prev == null || prev === 0n || prev === 0) return null;
    const c = typeof cur === 'bigint' ? num(cur) : cur;
    const p = typeof prev === 'bigint' ? num(prev) : prev;
    const x = Math.round(((c - p) / p) * 100);
    return (x > 0 ? '+' : x < 0 ? '−' : '±') + Math.abs(x) + '%';
  };
  const axisLabel = (b) => {
    const d = new Date(b.start);
    if (b.kind === 'hour') return LANG === 'ja' ? `${d.getHours()}時` : `${d.getHours()}:00`;
    if (b.kind === 'month') return LANG === 'ja' ? `${d.getMonth() + 1}月` : new Intl.DateTimeFormat(LOCALE, { month: 'short' }).format(d);
    return LANG === 'ja' ? `${d.getMonth() + 1}/${d.getDate()}` : new Intl.DateTimeFormat(LOCALE, { month: 'short', day: 'numeric' }).format(d);
  };
  const tipLabel = (b) => {
    const d = new Date(b.start);
    if (b.kind === 'hour') return `${pad(d.getHours())}:00–${pad((d.getHours() + 1) % 24)}:00`;
    if (b.kind === 'month') return new Intl.DateTimeFormat(LOCALE, { year: 'numeric', month: 'long' }).format(d);
    const day = (t) => new Intl.DateTimeFormat(LOCALE, { month: LANG === 'ja' ? 'long' : 'short', day: 'numeric', weekday: 'short' }).format(new Date(t));
    return b.kind === 'week' ? `${day(b.start)} – ${day(b.end - 1)}` : day(b.start);
  };
  function niceCeil(x) {
    if (x <= 0) return 1;
    const mag = 10 ** Math.floor(Math.log10(x));
    for (const m of [1, 1.2, 1.5, 2, 2.5, 3, 4, 5, 6, 8, 10]) if (m * mag >= x) return m * mag;
    return 10 * mag;
  }
  function drawChart(box, bs) {
    box.replaceChildren();
    if (!bs.length) return;
    const W = Math.max(260, box.clientWidth), H = 210, L = 48, R = 6, TOP = 10, B = 24;
    const pw = W - L - R, ph = H - TOP - B;
    const vals = bs.map((b) => num(b.sum));
    const max = niceCeil(Math.max(0, ...vals));
    const svg = sv('svg', { width: W, height: H, viewBox: `0 0 ${W} ${H}`, role: 'img' });
    for (const g of [0.5, 1]) {
      const y = TOP + ph - g * ph;
      svg.append(sv('line', { class: 'grid', x1: L, x2: W - R, y1: y, y2: y }));
      const t = sv('text', { class: 'axis', x: L - 8, y: y + 4, 'text-anchor': 'end' });
      t.textContent = compact.format(max * g);
      svg.append(t);
    }
    const zero = sv('text', { class: 'axis', x: L - 8, y: TOP + ph + 4, 'text-anchor': 'end' });
    zero.textContent = '0';
    svg.append(zero);
    const band = pw / bs.length;
    const bw = Math.min(24, Math.max(2, band - 2)); // at most 24px, and a 2px gap between bars
    const tip = h('div', { class: 'tip', hidden: true });
    const bars = [];
    const show = (i) => {
      const b = bs[i];
      bars.forEach((el, j) => el && el.classList.toggle('on', j === i));
      tip.replaceChildren(h('b', {}, amt(b.sum)), tipLabel(b) + ' · ' + T.nPay(b.n));
      tip.hidden = false;
      const cx = L + i * band + band / 2;
      const top = TOP + ph - (vals[i] / max) * ph;
      tip.style.left = Math.min(Math.max(cx, 70), W - 70) + 'px';
      tip.style.top = Math.max(top, 40) + 'px';
    };
    const hide = () => {
      tip.hidden = true;
      bars.forEach((el) => el && el.classList.remove('on'));
    };
    bs.forEach((b, i) => {
      const hit = sv('rect', { class: 'hit', x: L + i * band, y: TOP, width: band, height: ph, tabindex: 0, 'aria-label': `${tipLabel(b)} ${amt(b.sum)} ${T.nPay(b.n)}` });
      hit.addEventListener('mouseenter', () => show(i));
      hit.addEventListener('focus', () => show(i));
      hit.addEventListener('mouseleave', hide);
      hit.addEventListener('blur', hide);
      svg.append(hit);
    });
    bs.forEach((b, i) => {
      if (vals[i] <= 0) return bars.push(null);
      const bh = Math.max(2, (vals[i] / max) * ph);
      const x = L + i * band + (band - bw) / 2;
      const y = TOP + ph - bh;
      const r = Math.min(4, bw / 2, bh);
      const bar = sv('path', { class: 'bar', d: `M${x},${y + bh}V${y + r}A${r},${r} 0 0 1 ${x + r},${y}H${x + bw - r}A${r},${r} 0 0 1 ${x + bw},${y + r}V${y + bh}Z` });
      bars.push(bar);
      svg.append(bar);
    });
    svg.append(sv('line', { class: 'base', x1: L, x2: W - R, y1: TOP + ph, y2: TOP + ph }));
    const every = Math.max(1, Math.ceil(bs.length / Math.max(2, Math.floor(pw / 56))));
    bs.forEach((b, i) => {
      if (i % every && i !== bs.length - 1) return;
      if (i === bs.length - 1 && i % every && (i % every) < every / 2) return; // no crowding at the right end
      const t = sv('text', { class: 'axis', x: L + i * band + band / 2, y: H - 6, 'text-anchor': 'middle' });
      t.textContent = axisLabel(b);
      svg.append(t);
    });
    box.append(svg, tip);
  }

  // ───────── Pieces ─────────
  const pill = (status) => h('span', { class: 'pill ' + status }, T.status[status]);
  const descOf = (p) => p.memo || p.orderId || T.kinds[p.source];
  const loading = () => h('div', { class: 'table' }, h('div', { class: 'empty' }, T.loading));
  function paymentRows(rows, empty) {
    if (!rows.length) return h('div', { class: 'table' }, h('div', { class: 'empty' }, empty));
    return h('div', { class: 'table', role: 'table' },
      h('div', { class: 'trow thead', role: 'row' }, ['amount', 'status', 'desc', 'payer', 'date'].map((c) => h('div', { role: 'columnheader' }, T.cols[c]))),
      rows.map((p) => h('div', {
        class: 'trow' + (state.fresh.has(p.id) ? ' fresh' : ''), role: 'row', tabindex: 0, 'data-focus': 'row:' + p.id,
        onclick: () => openDetail(p), onkeydown: (e) => { if (e.key === 'Enter') openDetail(p); },
      },
      h('div', { class: 'c-amount', role: 'cell' }, money(p.amount)),
      h('div', { class: 'c-status', role: 'cell' }, pill(p.status)),
      h('div', { class: 'c-desc', role: 'cell' }, h('div', { class: 't' }, descOf(p)), h('div', { class: 's' }, [p.memo && p.orderId ? p.orderId : null, T.kinds[p.source]].filter(Boolean).join(' · '))),
      h('div', { class: 'c-payer', role: 'cell', title: p.payer || '' }, short(p.payer)),
      h('div', { class: 'c-date', role: 'cell' }, when(at(p))))));
  }
  function statCard(label, value, delta) {
    return h('div', { class: 'card stat' }, h('div', { class: 'label' }, label), h('div', { class: 'val' }, value), delta ? h('div', { class: 'delta' }, delta) : null);
  }
  function periodSeg() {
    return h('div', { class: 'seg', role: 'group' }, ['today', 'd7', 'd30', 'all'].map((k) => h('button', { type: 'button', 'data-focus': 'period:' + k, 'aria-pressed': String(state.period === k), onclick: () => { state.period = k; load(); } }, T.period[k])));
  }

  // ───────── Views ─────────
  function homeView() {
    const d = state.data;
    const head = h('div', { class: 'head' }, h('h1', {}, T.nav.home), periodSeg());
    if (!d.cur) return [head, loading()];
    const s = state.shop;
    const cur = d.cur;
    const prev = d.prev || null;
    const vs = (a, b) => (prev && pct(a, b) ? T.vs(T.prev[state.period], pct(a, b)) : null);
    const R = (x) => toRaw(x);
    const kind = cur.by === 'none' ? 'day' : cur.by;
    const bs = (cur.series || []).map((b) => ({ start: Date.parse(b.start), end: Date.parse(b.end), kind, sum: R(b.gross), n: b.count }));
    const chartBox = h('div', { class: 'chart', 'aria-label': T.chartAria(T.chart[kind], money(cur.gross)) });
    chartBox._buckets = bs;
    const today = state.period === 'today' ? cur : d.today;
    return [
      head,
      h('div', { class: 'top' },
        h('section', { class: 'card' },
          h('div', { class: 'label' }, T.balance),
          h('div', { class: 'big' }, money(s.balance)),
          h('p', { class: 'note' }, T.balanceNote),
          s.waiting.count ? h('p', { class: 'note' }, h('button', { class: 'linkish', type: 'button', onclick: () => go('payments', { status: 'reserved' }) }, T.waiting(money(s.waiting.amount), s.waiting.count))) : null,
          state.period === 'today' || !today ? null : h('div', { class: 'today' }, h('span', {}, T.period.today), h('span', {}, h('b', {}, money(today.gross)), ' · ' + T.nPay(today.count)))),
        h('section', { class: 'card' },
          h('div', { class: 'card-head' }, h('div', {}, h('div', { class: 'label' }, T.gross), h('div', { class: 'big' }, money(cur.gross))), h('div', { class: 'small' }, T.chart[kind])),
          prev && vs(R(cur.gross), R(prev.gross)) ? h('div', { class: 'delta' }, vs(R(cur.gross), R(prev.gross))) : null,
          chartBox)),
      h('div', { class: 'stats' },
        statCard(T.net, money(cur.net), prev ? vs(R(cur.net), R(prev.net)) : null),
        statCard(T.fee, money(cur.fee), cur.count ? T.nPay(cur.count) : null),
        statCard(T.countLabel, cur.count.toLocaleString(LOCALE), prev ? vs(cur.count, prev.count) : null),
        statCard(T.avg, cur.count ? money(cur.average, avgFrac()) : '—', prev ? vs(R(cur.average), R(prev.average)) : null),
        statCard(T.customersLabel, cur.customers.toLocaleString(LOCALE), prev ? vs(cur.customers, prev.customers) : null),
        statCard(T.freshLabel, cur.newCustomers.toLocaleString(LOCALE), prev ? vs(cur.newCustomers, prev.newCustomers) : null)),
      h('section', { class: 'card' },
        h('div', { class: 'card-head' }, h('h2', {}, T.recent), h('button', { class: 'linkish', type: 'button', onclick: () => go('payments') }, T.seeAll)),
        d.recent ? paymentRows(d.recent.data, T.none) : loading()),
    ];
  }

  let searchTimer = 0;
  function paymentsView() {
    const list = state.data.pay;
    const search = h('input', { class: 'input', type: 'search', id: 'q', 'data-focus': 'q', placeholder: T.search, 'aria-label': T.search, value: state.q, oninput: (e) => {
      state.q = e.target.value;
      state.payWant = PAGE;
      clearTimeout(searchTimer);
      searchTimer = setTimeout(load, 200);
    } });
    return [
      h('div', { class: 'head' }, h('h1', {}, T.nav.payments), h('button', { class: 'btn', type: 'button', onclick: exportCsv, disabled: !list || !list.total }, T.csv)),
      h('div', { class: 'tabs', role: 'tablist' }, ['all', ...STATUSES].map((s) => h('button', { type: 'button', role: 'tab', 'data-focus': 'tab:' + s, 'aria-selected': String(state.status === s), onclick: () => { state.status = s; state.payWant = PAGE; load(); } }, T.status[s], list ? h('span', { class: 'count' }, list.counts[s]) : null))),
      h('div', { class: 'toolbar' }, search),
      list ? paymentRows(list.data, list.counts.all || state.q ? T.noMatch : T.none) : loading(),
      list && list.hasMore ? h('div', { class: 'more' }, h('button', { class: 'btn', type: 'button', 'data-focus': 'more', onclick: () => { state.payWant += PAGE; load(); } }, T.more)) : null,
    ];
  }

  function customersView() {
    const list = state.data.cust;
    return [
      h('div', { class: 'head' }, h('h1', {}, T.nav.customers)),
      !list ? loading()
        : list.data.length
          ? h('div', { class: 'table', role: 'table' },
            h('div', { class: 'trow cust thead', role: 'row' }, ['customer', 'count', 'total', 'last'].map((c) => h('div', { role: 'columnheader' }, T.cols[c]))),
            list.data.map((c) => h('div', { class: 'trow cust', role: 'row', tabindex: 0, onclick: () => go('payments', { q: c.payer }), onkeydown: (e) => { if (e.key === 'Enter') go('payments', { q: c.payer }); } },
              h('div', { class: 'mono', role: 'cell', title: c.payer }, short(c.payer)),
              h('div', { class: 'c-num', role: 'cell' }, T.nPay(c.count)),
              h('div', { class: 'c-amount', role: 'cell' }, money(c.total)),
              h('div', { class: 'c-date', role: 'cell' }, when(c.lastPaidAt)))))
          : h('div', { class: 'table' }, h('div', { class: 'empty' }, T.none)),
      list && list.hasMore ? h('div', { class: 'more' }, h('button', { class: 'btn', type: 'button', 'data-focus': 'more', onclick: () => { state.custWant += PAGE; load(); } }, T.more)) : null,
    ];
  }

  function linksView() {
    const s = state.shop;
    const list = state.data.links;
    const head = h('div', { class: 'head' }, h('h1', {}, T.nav.links));
    if (!s.links) return [head, h('div', { class: 'card' }, h('p', { class: 'note' }, T.linksOff))];
    let top;
    if (s.access !== 'full') {
      top = h('section', { class: 'card' }, h('p', { class: 'note' }, T.linksIntro), h('p', { class: 'note' }, T.readOnlyNote));
    } else {
      // what is typed lives in state, so a redraw (new data every 10 seconds) keeps it
      const amountIn = h('input', { class: 'input', inputmode: 'decimal', required: true, autocomplete: 'off', placeholder: '3000', value: state.form.amount, 'data-focus': 'form:amount', oninput: (e) => (state.form.amount = e.target.value) });
      const memoIn = h('input', { class: 'input', maxlength: 120, autocomplete: 'off', value: state.form.memo, 'data-focus': 'form:memo', oninput: (e) => (state.form.memo = e.target.value) });
      const errP = h('p', { class: 'err', hidden: true });
      const form = h('form', { class: 'form', onsubmit: async (e) => {
        e.preventDefault();
        errP.hidden = true;
        try {
          state.made = await call('/links', { method: 'POST', body: { amount: state.form.amount.trim().replace(/,/g, ''), memo: state.form.memo.trim() } });
          state.form = { amount: '', memo: '' };
          state.raw = null; // draw again even if nothing else changed
          await load();
        } catch (err) {
          if (err.auth) return logout(T.login.wrong);
          errP.textContent = err.message;
          errP.hidden = false;
        }
      } },
      h('label', {}, T.linkAmount + '（' + sym() + '）', amountIn), h('label', {}, T.linkMemo, memoIn), h('button', { class: 'btn primary', type: 'submit' }, T.linkCreate));
      top = h('section', { class: 'card' }, h('p', { class: 'note' }, T.linksIntro + ' ' + T.linkFeeNote), form, errP,
        state.made ? h('div', { class: 'made' }, h('b', {}, T.linkMade), h('span', { class: 'mono' }, readable(state.made.url)), copyBtn(state.made.url)) : null);
    }
    return [
      head, top,
      !list ? loading()
        : list.data.length
          ? h('div', { class: 'table', role: 'table' },
            h('div', { class: 'trow lnk thead', role: 'row' }, ['memo', 'amount', 'times', 'created'].map((c) => h('div', { role: 'columnheader' }, T.cols[c])), h('div', {})),
            list.data.map((l) => h('div', { class: 'trow lnk', role: 'row' },
              h('div', { class: 'c-desc', role: 'cell' }, h('div', { class: 't' }, l.memo || l.id), h('div', { class: 's' }, l.count ? money(l.total) : '')),
              h('div', { class: 'c-amount', role: 'cell' }, money(l.amount)),
              h('div', { class: 'c-num', role: 'cell' }, T.times(l.count)),
              h('div', { class: 'c-date', role: 'cell' }, when(l.createdAt)),
              h('div', { role: 'cell' }, copyBtn(l.url), ' ', h('a', { class: 'copy', href: l.url, target: '_blank', rel: 'noopener noreferrer' }, T.open)))))
          : null,
    ];
  }

  // ───────── Refunds and redemptions: the server prepares a transfer, the shop's own wallet signs it ─────────
  const actPill = (st) => h('span', { class: 'pill ' + (st === 'refunded' || st === 'sent' ? 'paid' : st === 'open' ? 'reserved' : 'expired') }, T.act.status[st] || st);
  // the passkey wallet (wallet/), opened in a popup and spoken to with postMessage, as Yenrail.passkeyWallet does
  let passkeyCache = null;
  function passkeyProvider(walletUrl) {
    if (passkeyCache && passkeyCache.url === walletUrl) return passkeyCache.p;
    const u = new URL(walletUrl, location.href);
    u.hash = 'popup';
    const origin = u.origin;
    let win = null;
    let ready = null;
    let seq = 0;
    const pending = new Map();
    addEventListener('message', (e) => {
      if (e.origin !== origin || !win || e.source !== win || !e.data) return;
      if (e.data.ep === 'ready' && ready) return ready.resolve();
      if (e.data.ep !== 'res' || !pending.has(e.data.id)) return;
      const q = pending.get(e.data.id);
      pending.delete(e.data.id);
      if (e.data.error) q.reject(Object.assign(new Error(e.data.error.message || 'Wallet error'), { code: e.data.error.code }));
      else q.resolve(e.data.result);
    });
    const p = {
      isPasskeyWallet: true,
      open() {
        if (win && !win.closed) return win.focus();
        win = window.open(u.href, 'yenrail-wallet', 'popup=yes,width=440,height=720');
        if (!win) throw new Error(T.act.popupBlocked);
        let resolve;
        const wait = new Promise((r) => (resolve = r));
        ready = { promise: wait, resolve };
        const timer = setInterval(() => {
          if (win && win.closed) {
            clearInterval(timer);
            for (const [, q] of pending) q.reject(Object.assign(new Error(T.act.refused), { code: 4001 }));
            pending.clear();
            win = null;
          }
        }, 400);
      },
      async request({ method, params }) {
        p.open();
        await ready.promise;
        const id = ++seq;
        return new Promise((resolve, reject) => {
          pending.set(id, { resolve, reject });
          win.postMessage({ ep: 'req', id, method, params: params || [] }, origin);
        });
      },
    };
    passkeyCache = { url: walletUrl, p };
    return p;
  }
  const EIP712_DOMAIN = [{ name: 'name', type: 'string' }, { name: 'version', type: 'string' }, { name: 'chainId', type: 'uint256' }, { name: 'verifyingContract', type: 'address' }];
  // the wallet in this browser (or the host's, X.provider) signs the prepared transfer; it must be the sender
  async function walletSign(from, typed, given) {
    const eth = given || X.provider || window.ethereum;
    if (!eth || typeof eth.request !== 'function') throw new Error(T.act.noWallet);
    const accounts = await eth.request({ method: 'eth_requestAccounts' });
    // the passkey wallet signs for its shop receiving addresses too, and checks the sender itself
    const me = eth.isPasskeyWallet ? from : (accounts || []).find((a) => String(a).toLowerCase() === from.toLowerCase());
    if (!me) throw new Error(T.act.wrongWallet(short(accounts && accounts[0]), from));
    const want = Number(typed.domain.chainId);
    if (!eth.isPasskeyWallet && Number(await eth.request({ method: 'eth_chainId' })) !== want) {
      try {
        await eth.request({ method: 'wallet_switchEthereumChain', params: [{ chainId: '0x' + want.toString(16) }] });
      } catch (e) {
        throw new Error(T.act.wrongChain(want));
      }
    }
    const data = { types: Object.assign({ EIP712Domain: EIP712_DOMAIN }, typed.types), domain: typed.domain, primaryType: typed.primaryType, message: typed.message };
    try {
      return await eth.request({ method: 'eth_signTypedData_v4', params: [me, JSON.stringify(data)] });
    } catch (e) {
      throw new Error(e && e.code === 4001 ? T.act.refused : (e && e.message) || T.act.refused);
    }
  }
  async function signAndSend(f, provider) {
    state.actMsg = { ok: true, text: T.act.signing };
    render();
    let signature;
    try {
      signature = await walletSign(f.from, f.sign, provider);
    } catch (err) {
      state.actMsg = { ok: false, text: err.message };
      return render();
    }
    await actDo('/submit', { signature }, T.act.done);
  }
  function startAct(kind, f) {
    state.act = { kind, id: f.id, f };
    state.actMsg = null;
    state.txIn = '';
    state.raw = null;
    render();
    load();
  }
  async function actDo(path, body, okMsg) {
    if (state.actBusy) return;
    state.actBusy = true;
    state.actMsg = null;
    render();
    try {
      state.act.f = await call('/' + state.act.kind + '/' + encodeURIComponent(state.act.id) + path, { method: 'POST', body: body || {} });
      state.actMsg = okMsg ? { ok: true, text: okMsg } : null;
    } catch (err) {
      if (err.auth) return logout(T.login.wrong);
      state.actMsg = { ok: false, text: err.message };
    } finally {
      state.actBusy = false;
    }
    state.raw = null;
    render();
    load();
  }
  function actPanel() {
    const a = state.act;
    if (!a) return null;
    const f = a.f;
    const refund = a.kind === 'refunds';
    const row = (k, v) => (v == null || v === '' ? null : [h('dt', {}, k), h('dd', {}, v)]);
    const mono = (v) => [h('span', { class: 'mono' }, v), ' ', copyBtn(v)];
    const open = f.status === 'open' && state.shop.access === 'full';
    const base = location.origin + API.replace(/\/v1$/, '');
    const cmd = refund
      ? `npx yenrail refund --api ${base} --key-file api-key.txt --refund ${f.id} --phrase phrase.txt`
      : `npx yenrail redeem --api ${base} --key-file api-key.txt --redemption ${f.id} --wallet-key key.txt`;
    const txInput = h('input', { class: 'input', autocomplete: 'off', spellcheck: 'false', placeholder: T.act.txIn, 'aria-label': T.act.txIn, value: state.txIn, 'data-focus': 'act:tx', oninput: (e) => (state.txIn = e.target.value) });
    return h('section', { class: 'card act', 'data-act': f.id },
      h('div', { class: 'card-head' }, h('h2', {}, (refund ? T.nav.refunds : T.nav.yen) + ' ', money(f.amount)), actPill(f.status)),
      h('dl', { class: 'dl' },
        row(T.act.to, mono(f.to)),
        row(T.act.from, mono(f.from)),
        refund ? row(T.act.reason, f.reason) : row(T.act.reference, f.reference),
        refund ? row(T.rf.payment, h('span', { class: 'mono' }, f.payment)) : row(T.act.deadline, when(f.deadline)),
        f.status === 'open' ? row(T.act.expires, when(f.expiresAt)) : null,
        row(T.act.tx, f.txHash ? [h('span', { class: 'mono' }, f.txHash), f.explorerUrl ? [' ', h('a', { class: 'copy', href: f.explorerUrl, target: '_blank', rel: 'noopener noreferrer' }, T.d.explorer)] : null] : null)),
      !refund && open ? h('p', { class: 'note' }, T.yen.check) : null,
      state.actMsg ? h('p', { class: state.actMsg.ok ? 'ok' : 'err', role: 'status' }, state.actMsg.text) : null,
      open ? h('div', { class: 'actions' },
        h('button', { class: 'btn primary', type: 'button', 'data-focus': 'act:sign', disabled: state.actBusy || !f.sign, onclick: () => signAndSend(f, null) }, T.act.sign),
        state.shop.walletUrl ? h('button', { class: 'btn', type: 'button', 'data-focus': 'act:passkey', disabled: state.actBusy || !f.sign, onclick: () => {
          let p;
          try {
            p = passkeyProvider(state.shop.walletUrl);
            p.open(); // in the click itself, so the browser lets the window open
          } catch (err) {
            state.actMsg = { ok: false, text: err.message };
            return render();
          }
          signAndSend(f, p);
        } }, T.act.passkey) : null,
        h('button', { class: 'btn danger', type: 'button', 'data-focus': 'act:cancel', disabled: state.actBusy, onclick: () => actDo('/cancel') }, T.act.cancel)) : null,
      open ? h('details', { class: 'other' }, h('summary', {}, T.act.other),
        h('p', { class: 'note' }, refund ? T.act.cmdRefund : T.act.cmdRedeem),
        h('div', { class: 'ex' }, h('div', { class: 'ex-head' }, h('span', {}), copyBtn(cmd)), h('pre', { class: 'code' }, cmd)),
        h('p', { class: 'note' }, T.act.manual + ' — ' + (refund ? T.act.manualRefund : T.act.manualRedeem)),
        h('form', { class: 'form row', onsubmit: (e) => {
          e.preventDefault();
          actDo('/confirm', { txHash: state.txIn.trim() }, T.act.done);
        } }, txInput, h('button', { class: 'btn', type: 'submit', disabled: state.actBusy }, T.act.record))) : null,
      h('div', { class: 'actions' }, h('button', { class: 'linkish', type: 'button', onclick: () => { state.act = null; state.actMsg = null; render(); } }, T.act.close)));
  }
  function actRows(list, kind) {
    if (!list) return loading();
    if (!list.data.length) return h('div', { class: 'table' }, h('div', { class: 'empty' }, kind === 'refunds' ? T.rf.none : T.yen.none));
    return h('div', { class: 'table', role: 'table' },
      h('div', { class: 'trow act-row thead', role: 'row' }, [T.cols.amount, T.cols.status, kind === 'refunds' ? T.act.reason : T.act.reference, T.act.to, T.cols.date].map((c) => h('div', { role: 'columnheader' }, c))),
      list.data.map((f) => h('div', { class: 'trow act-row', role: 'row', tabindex: 0, 'data-focus': 'act-row:' + f.id, onclick: () => startAct(kind, f), onkeydown: (e) => { if (e.key === 'Enter') startAct(kind, f); } },
        h('div', { class: 'c-amount', role: 'cell' }, money(f.amount)),
        h('div', { class: 'c-status', role: 'cell' }, actPill(f.status)),
        h('div', { class: 'c-desc', role: 'cell' }, h('div', { class: 't' }, (kind === 'refunds' ? f.reason : f.reference) || '—')),
        h('div', { class: 'c-payer', role: 'cell', title: f.to }, short(f.to)),
        h('div', { class: 'c-date', role: 'cell' }, when(f.refundedAt || f.sentAt || f.createdAt)))));
  }
  function refundsView() {
    return [
      h('div', { class: 'head' }, h('h1', {}, T.nav.refunds)),
      h('section', { class: 'card' }, h('p', { class: 'note' }, T.rf.intro), state.shop.access !== 'full' ? h('p', { class: 'note' }, T.rf.readOnly) : null),
      state.act && state.act.kind === 'refunds' ? actPanel() : null,
      actRows(state.data.refunds, 'refunds'),
    ];
  }
  // the form a payment's drawer shows: how much of it to send back
  function refundForm(p) {
    const left = toRaw(p.amount) - toRaw(p.refunded || '0');
    if (state.act && state.act.kind === 'refunds' && state.act.f.payment === p.id) return actPanel();
    if (p.status !== 'paid' || left <= 0n) return null;
    if (state.shop.access !== 'full') return h('p', { class: 'note' }, T.rf.readOnly);
    if (!state.refunding) return h('div', { class: 'actions' }, h('button', { class: 'btn', type: 'button', 'data-focus': 'refund:open', onclick: () => { state.refunding = true; state.rform = { amount: plain(left), reason: '' }; state.actMsg = null; render(); } }, T.rf.make));
    const amountIn = h('input', { class: 'input', inputmode: 'decimal', required: true, autocomplete: 'off', value: state.rform.amount, 'data-focus': 'refund:amount', oninput: (e) => (state.rform.amount = e.target.value) });
    const reasonIn = h('input', { class: 'input', maxlength: 200, autocomplete: 'off', placeholder: T.rf.reasonPh, value: state.rform.reason, 'data-focus': 'refund:reason', oninput: (e) => (state.rform.reason = e.target.value) });
    return h('section', {}, h('h2', {}, T.rf.make), h('p', { class: 'note' }, T.rf.intro),
      h('form', { class: 'form', onsubmit: async (e) => {
        e.preventDefault();
        try {
          const f = await call('/refunds', { method: 'POST', body: { payment: p.id, amount: state.rform.amount.trim().replace(/,/g, ''), reason: state.rform.reason.trim() } });
          state.refunding = false;
          startAct('refunds', f);
        } catch (err) {
          if (err.auth) return logout(T.login.wrong);
          state.actMsg = { ok: false, text: err.message };
          render();
        }
      } }, h('label', {}, T.act.amount + '（' + sym() + '）', amountIn), h('label', {}, T.act.reason, reasonIn), h('button', { class: 'btn primary', type: 'submit' }, T.rf.create)),
      state.actMsg && !state.actMsg.ok ? h('p', { class: 'err' }, state.actMsg.text) : null);
  }
  function yenView() {
    const r = state.data.redeemable;
    const head = h('div', { class: 'head' }, h('h1', {}, T.nav.yen));
    const stat = (label, v) => h('div', { class: 'card stat' }, h('div', { class: 'label' }, label), h('div', { class: 'val' }, v));
    let form = null;
    if (state.shop.access !== 'full') form = h('p', { class: 'note' }, T.yen.readOnly);
    else {
      const y = state.yform;
      const inp = (k, attrs) => h('input', Object.assign({ class: 'input', autocomplete: 'off', value: y[k], 'data-focus': 'yen:' + k, oninput: (e) => (y[k] = e.target.value) }, attrs));
      form = h('form', { class: 'form wide', onsubmit: async (e) => {
        e.preventDefault();
        try {
          const f = await call('/redemptions', { method: 'POST', body: { to: y.to.trim(), amount: y.amount.trim().replace(/,/g, ''), deadline: y.deadline ? new Date(y.deadline).toISOString() : '', reference: y.reference.trim() } });
          state.yform = { to: '', amount: '', deadline: '', reference: '' };
          startAct('redemptions', f);
        } catch (err) {
          if (err.auth) return logout(T.login.wrong);
          state.actMsg = { ok: false, text: err.message };
          render();
        }
      } },
      h('label', {}, T.yen.to, inp('to', { required: true, spellcheck: 'false', placeholder: '0x…' })),
      h('label', {}, T.yen.amount, inp('amount', { required: true, inputmode: 'numeric', placeholder: '3000' })),
      h('label', {}, T.yen.deadline, inp('deadline', { required: true, type: 'datetime-local' })),
      h('label', {}, T.yen.reference, inp('reference', { maxlength: 64 })),
      h('button', { class: 'btn primary', type: 'submit' }, T.yen.create));
    }
    return [
      head,
      h('section', { class: 'card' }, h('p', { class: 'note' }, T.yen.intro),
        r ? h('div', { class: 'made' }, h('b', {}, T.yen.wallet), h('span', { class: 'mono' }, r.wallet), copyBtn(r.wallet)) : null),
      r ? h('div', { class: 'stats' }, stat(T.yen.available, money(r.available)), stat(T.yen.balance, money(r.balance)), stat(T.yen.booked, money(r.booked))) : loading(),
      r && toRaw(r.elsewhere || '0') > 0n ? h('p', { class: 'note' }, T.yen.elsewhere(money(r.elsewhere))) : null,
      state.act && state.act.kind === 'redemptions' ? actPanel() : h('section', { class: 'card' },
        h('ol', { class: 'steps' }, T.yen.steps.map((t) => h('li', {}, t))),
        h('p', {}, h('a', { class: 'btn', href: 'https://ex.jpyc.co.jp/', target: '_blank', rel: 'noopener noreferrer' }, T.yen.open)),
        form,
        state.actMsg && !state.actMsg.ok ? h('p', { class: 'err' }, state.actMsg.text) : null),
      actRows(state.data.rdms, 'redemptions'),
    ];
  }

  // ───────── Events: every notice the shop was owed, and how each endpoint answered ─────────
  const evState = (e) => (!e.deliveries.length ? null : e.deliveries.some((d) => d.status === 'failed') ? 'failed' : e.deliveries.some((d) => d.status === 'pending') ? 'pending' : 'ok');
  const evPill = (st) => (st ? h('span', { class: 'pill ' + (st === 'ok' ? 'paid' : st === 'pending' ? 'reserved' : 'expired') }, T.ev.st[st]) : h('span', { class: 'note' }, T.ev.noHooks));
  function eventsView() {
    const list = state.data.events;
    const open = state.evOpen;
    const rows = !list ? loading()
      : !list.data.length ? h('div', { class: 'table' }, h('div', { class: 'empty' }, T.ev.none))
        : h('div', { class: 'table', role: 'table' },
          h('div', { class: 'trow ev-row thead', role: 'row' }, [T.ev.type, T.ev.deliveries, T.ev.when].map((c) => h('div', { role: 'columnheader' }, c))),
          list.data.map((e) => [
            h('div', { class: 'trow ev-row', role: 'row', tabindex: 0, 'data-focus': 'ev:' + e.id, 'aria-expanded': String(open === e.id), onclick: () => { state.evOpen = open === e.id ? null : e.id; state.evMsg = null; render(); }, onkeydown: (k) => { if (k.key === 'Enter') { state.evOpen = open === e.id ? null : e.id; render(); } } },
              h('div', { class: 'c-desc', role: 'cell' }, h('div', { class: 't mono' }, e.type), h('div', { class: 's mono' }, e.id)),
              h('div', { class: 'c-status', role: 'cell' }, evPill(evState(e))),
              h('div', { class: 'c-date', role: 'cell' }, when(e.createdAt))),
            open === e.id ? h('div', { class: 'ev-detail' },
              e.deliveries.map((d) => h('dl', { class: 'dl' },
                h('dt', {}, T.ev.url), h('dd', { class: 'mono' }, d.url),
                h('dt', {}, T.ev.deliveries), h('dd', {}, evPill(d.status), ' ', T.ev.attempts(d.attempts)),
                d.lastStatus || d.lastError ? [h('dt', {}, T.ev.last), h('dd', {}, d.lastStatus ? 'HTTP ' + d.lastStatus : d.lastError)] : null,
                d.status === 'pending' && d.nextAt ? [h('dt', {}, T.ev.next), h('dd', {}, when(d.nextAt))] : null)),
              state.shop.access === 'full' && e.deliveries.length ? h('div', { class: 'actions' }, h('button', { class: 'btn', type: 'button', 'data-focus': 'ev:resend', onclick: async () => {
                try {
                  await call('/events/' + encodeURIComponent(e.id) + '/resend', { method: 'POST', body: {} });
                  state.evMsg = { ok: true, text: T.ev.resent };
                } catch (err) {
                  if (err.auth) return logout(T.login.wrong);
                  state.evMsg = { ok: false, text: err.message };
                }
                state.raw = null;
                load();
              } }, T.ev.resend), state.evMsg ? h('span', { class: state.evMsg.ok ? 'ok' : 'err' }, state.evMsg.text) : null)
                : state.shop.access !== 'full' ? h('p', { class: 'note' }, T.ev.readOnly) : null) : null,
          ]));
    return [h('div', { class: 'head' }, h('h1', {}, T.nav.events)), h('section', { class: 'card' }, h('p', { class: 'note' }, T.ev.intro)), rows];
  }

  // the API itself: where it is, what a call looks like, and the webhooks
  function apiView() {
    const s = state.shop;
    const base = location.origin + API;
    const from = new Date(startOfDay(Date.now())).toISOString();
    const auth = 'curl -H "Authorization: Bearer $KEY" ';
    const ex = [
      [T.api.exToday, `${auth}"${base}/summary?from=${from}&by=hour&tz=${TZ}"`],
      [T.api.exPaid, `${auth}"${base}/payments?status=paid&limit=10"`],
      [T.api.exCsv, `${auth}"${base}/payments?format=csv&lang=${LANG}&tz=${TZ}" -o payments.csv`],
    ];
    if (s.access === 'full') {
      if (s.links) ex.push([T.api.exLink, `${auth}-H "Content-Type: application/json" \\\n  -d '{"amount":"3000","memo":"..."}' "${base}/links"`]);
      ex.push([T.api.exInvoice, `${auth}-H "Content-Type: application/json" \\\n  -d '{"amount":"1200","orderId":"order-1"}' "${base}/invoices"`]);
    }
    const results = state.hookResults;
    return [
      h('div', { class: 'head' }, h('h1', {}, T.nav.api)),
      h('section', { class: 'card' },
        h('p', { class: 'note' }, T.api.intro),
        h('div', { class: 'made' }, h('b', {}, T.api.base), h('span', { class: 'mono' }, base), copyBtn(base)),
        h('p', { class: 'note' }, T.api.keyNote)),
      h('section', { class: 'card' },
        h('h2', {}, T.api.examples),
        ex.map(([label, code]) => h('div', { class: 'ex' }, h('div', { class: 'ex-head' }, h('span', {}, label), copyBtn(code)), h('pre', { class: 'code' }, code)))),
      h('section', { class: 'card' },
        h('div', { class: 'card-head' }, h('h2', {}, T.api.hooks),
          s.webhooks && s.access === 'full' ? h('button', { class: 'btn', type: 'button', 'data-focus': 'hooktest', onclick: async () => {
            try {
              state.hookResults = (await call('/webhooks/test', { method: 'POST', body: {} })).data;
            } catch (err) {
              if (err.auth) return logout(T.login.wrong);
              state.hookResults = [{ url: '', ok: false, error: err.message }];
            }
            render();
          } }, T.api.test) : null),
        h('p', { class: 'note' }, s.webhooks ? T.api.hooksOn(s.webhooks) : T.api.hooksOff),
        results ? h('ul', { class: 'results' }, results.map((r) => h('li', {}, h('span', { class: 'mono' }, r.url), h('span', { class: r.ok ? '' : 'err' }, r.ok ? T.api.ok(r.status) : T.api.ng(r.error))))) : null),
    ];
  }

  function openDetail(p) {
    state.detail = p.id;
    state.refunding = false;
    state.actMsg = null;
    state.data.detail = p; // shown at once; the next look reads it fresh
    render();
    const c = document.querySelector('.drawer [data-close]');
    if (c) c.focus();
    load();
  }
  function detailView() {
    const p = state.data.detail;
    if (!p) return null;
    const close = () => {
      state.detail = null;
      state.data.detail = null;
      state.refunding = false;
      if (state.act && state.act.kind === 'refunds') state.act = null;
      render();
    };
    const steps = [];
    if (p.link) steps.push([T.d.linkMade, p.link.createdAt, true]);
    if (p.createdAt) steps.push([T.d.created, p.createdAt, true]);
    if (p.reservedAt) steps.push([T.d.reserved, p.reservedAt, true]);
    if (p.status === 'paid') steps.push([T.d.paid, p.paidAt, true]);
    else if (p.status === 'expired') steps.push([T.d.expired, p.expiresAt, true]);
    else if (p.expiresAt) steps.push([T.d.expires, p.expiresAt, false]);
    const row = (k, v) => (v == null || v === '' ? null : [h('dt', {}, k), h('dd', {}, v)]);
    const ex = p.explorerUrl ? h('a', { class: 'copy', href: p.explorerUrl, target: '_blank', rel: 'noopener noreferrer' }, T.d.explorer) : null;
    return [
      h('div', { class: 'scrim', onclick: close }),
      h('aside', { class: 'drawer', role: 'dialog', 'aria-modal': 'true', 'aria-label': money(p.amount) },
        h('div', { class: 'top-row' }, pill(p.status), h('button', { class: 'btn', type: 'button', 'data-close': true, 'data-focus': 'close', onclick: close }, T.d.close)),
        h('div', { class: 'big' }, money(p.amount)),
        h('div', { class: 'split' }, h('span', {}, T.net + ' ', h('b', {}, money(p.net))), h('span', {}, T.fee + ' ', h('b', {}, money(p.fee)))),
        p.status === 'reserved' ? h('p', { class: 'note' }, T.d.reservedNote) : null,
        p.refunded && toRaw(p.refunded) > 0n ? h('p', { class: 'note' }, T.rf.refunded(money(p.refunded))) : null,
        refundForm(p),
        h('section', {}, h('h2', {}, T.d.timeline), h('ol', { class: 'tl' }, steps.map(([label, t, done]) => h('li', { class: done ? 'done' : '' }, label, h('span', { class: 'when' }, when(t)))))),
        h('section', {}, h('h2', {}, T.d.info), h('dl', { class: 'dl' },
          row(T.d.memo, p.memo),
          row(T.d.order, p.orderId),
          row(T.d.kind, T.kinds[p.source]),
          row(T.d.invoice, p.invoiceId ? h('span', { class: 'mono' }, p.invoiceId) : null),
          row(T.d.link, p.link ? h('span', { class: 'mono' }, p.link.id) : null),
          row(T.d.payer, p.payer ? [h('span', { class: 'mono' }, p.payer), ' ', copyBtn(p.payer)] : null),
          row(T.d.tx, p.txHash ? [h('span', { class: 'mono' }, p.txHash), ' ', copyBtn(p.txHash), ex ? [' ', ex] : null] : null),
          row(T.d.block, p.blockNumber != null ? p.blockNumber.toLocaleString(LOCALE) : null),
          row(T.d.ref, p.ref ? h('span', { class: 'mono' }, p.ref) : null),
          row(T.d.id, [h('span', { class: 'mono' }, p.id), ' ', copyBtn(p.id)]))),
        p.status === 'paid' && p.txHash ? h('p', { class: 'note' }, T.d.chainNote) : null),
    ];
  }

  async function exportCsv() {
    try {
      const blob = await call('/payments' + qs({ format: 'csv', status: state.status === 'all' ? null : state.status, q: state.q.trim(), tz: TZ, lang: LANG }), { blob: true });
      const d = new Date();
      const a = h('a', { href: URL.createObjectURL(blob), download: `payments-${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}.csv` });
      document.body.append(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(a.href), 1000);
    } catch (e) {
      if (e.auth) return signedOut();
      state.err = e.server ? e.message : T.network;
      render();
    }
  }

  function go(view, opts) {
    Object.assign(state, { view, status: 'all', q: '', payWant: PAGE, custWant: PAGE, detail: null, made: view === 'links' ? state.made : null, act: null, actMsg: null, refunding: false }, opts || {});
    state.data = { shop: state.data.shop };
    render();
    window.scrollTo(0, 0);
    load();
  }

  function loginView() {
    const input = h('input', { class: 'input', type: 'password', autocomplete: 'current-password', 'aria-label': T.login.key, placeholder: T.login.key, required: true });
    return h('div', { class: 'login' }, h('form', { class: 'card', onsubmit: (e) => {
      e.preventDefault();
      state.key = input.value.trim();
      localStorage.setItem(KEY_NAME, state.key);
      state.loginErr = null;
      render();
      load();
    } },
    h('h1', {}, T.login.title), input, state.loginErr ? h('p', { class: 'err' }, state.loginErr) : null, h('button', { class: 'btn primary', type: 'submit' }, T.login.open), h('p', { class: 'note' }, T.login.note)));
  }

  const stamp = () => T.updated(new Intl.DateTimeFormat(LOCALE, { hour: '2-digit', minute: '2-digit', second: '2-digit' }).format(new Date(state.updated)));

  // ───────── Render ─────────
  const root = document.getElementById('root');
  const views = { home: homeView, payments: paymentsView, customers: customersView, links: linksView, refunds: refundsView, yen: yenView, events: eventsView, api: apiView };
  // a host's pages are added once it is ready, so it can choose them for the person (X.views)
  let extViews = [];
  function addViews() {
    extViews = (X.views || []).filter((v) => v && v.key && !views[v.key] && typeof v.render === 'function');
    for (const v of extViews) views[v.key] = () => v.render(ctx());
  }
  const label = (k) => (T.nav[k] != null ? T.nav[k] : ((extViews.find((v) => v.key === k) || {}).label || {})[LANG] || k);
  // what a host's page gets to build with
  const ctx = () => ({ h, T, LANG, LOCALE, TZ, state, render, load, go, call, qs, copyBtn, money, when, short, pill, toRaw, fmt });
  function render() {
    const active = document.activeElement;
    const focusKey = active && active.getAttribute && active.getAttribute('data-focus');
    const caret = focusKey && active.tagName === 'INPUT' ? { start: active.selectionStart, end: active.selectionEnd } : null;
    if (!state.key) {
      document.body.classList.remove('lock');
      return root.replaceChildren(loginView());
    }
    if (!state.shop) return root.replaceChildren(h('div', { class: 'login' }, h('p', { class: 'note' }, state.err || T.loading)));
    const s = state.shop;
    const drawer = state.detail ? detailView() : null;
    root.replaceChildren(h('div', { class: 'app' },
      h('aside', { class: 'side' },
        h('div', { class: 'brand' }, h('b', {}, s.name || T.shop), s.test ? h('span', { class: 'badge', title: T.testNote }, T.test) : null,
          h('span', { class: 'addr', title: s.payee }, short(s.payee), copyBtn(s.payee))),
        X.side ? X.side(ctx()) : null,
        h('nav', { class: 'nav' }, Object.keys(views).filter((k) => k !== 'yen' || s.redeem).map((k) => h('button', { type: 'button', 'data-focus': 'nav:' + k, 'aria-current': state.view === k ? 'page' : null, onclick: () => go(k) }, label(k)))),
        h('div', { class: 'foot' }, s.test ? h('span', {}, T.testNote) : null, s.access !== 'full' ? h('span', {}, T.readOnly) : null, h('button', { class: 'linkish', type: 'button', onclick: () => logout() }, T.logout))),
      h('main', { class: 'main' },
        state.err ? h('div', { class: 'banner' }, state.err) : null,
        X.banner ? X.banner(ctx()) : null,
        h('div', { class: 'view' }, views[state.view]()),
        h('p', { class: 'updated' }, stamp()))),
    ...(drawer || []));
    document.body.classList.toggle('lock', !!drawer);
    // on a phone the pages are one row that scrolls: keep the current one in sight
    const nav = root.querySelector('.nav');
    const cur = nav && nav.querySelector('[aria-current="page"]');
    if (cur && nav.scrollWidth > nav.clientWidth) {
      const n = nav.getBoundingClientRect();
      const c = cur.getBoundingClientRect();
      if (c.left < n.left || c.right > n.right) nav.scrollLeft += c.left - n.left - 16;
    }
    for (const box of root.querySelectorAll('.chart')) if (box._buckets) drawChart(box, box._buckets);
    if (focusKey) {
      const again = [...root.querySelectorAll('[data-focus]')].find((el) => el.getAttribute('data-focus') === focusKey);
      if (again) {
        again.focus();
        if (caret && caret.start != null) {
          try {
            again.setSelectionRange(caret.start, caret.end);
          } catch (e) { /* an input without a caret */ }
        }
      }
    }
  }

  let resizeTimer = 0;
  addEventListener('resize', () => {
    clearTimeout(resizeTimer);
    resizeTimer = setTimeout(() => {
      for (const box of root.querySelectorAll('.chart')) if (box._buckets) drawChart(box, box._buckets);
    }, 120);
  });
  addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && state.detail) {
      state.detail = null;
      state.data.detail = null;
      render();
    }
  });
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden && state.key) load();
  });
  setInterval(() => {
    if (!document.hidden && state.key) load();
  }, 10000);

  Promise.resolve(X.ready).then(() => {
    addViews();
    if (X.session) {
      state.key = 'session'; // the host's cookie stands in for the key
    } else {
      // a key handed over in the address (#key=...) is kept in this browser and taken out of the address
      const m = location.hash.match(/^#key=(.+)$/);
      if (m) {
        localStorage.setItem(KEY_NAME, decodeURIComponent(m[1]));
        history.replaceState(null, '', location.pathname + location.search);
      }
      state.key = localStorage.getItem(KEY_NAME);
    }
    if (X.view && views[X.view]) state.view = X.view;
    render();
    if (state.key) load();
  });
})();
