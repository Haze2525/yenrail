// The register: the shop types the amount, a QR code appears, the customer scans it with the phone's camera and
// pays in the passkey wallet; the screen turns to "paid" when the payment is on chain. Each sale is a payment link
// (POST /v1/links), so it gets the shop's next receiving address. Uses the shop's API key, like the dashboard.
(() => {
  'use strict';
  const ja = /^ja/i.test(navigator.language || '') || document.documentElement.lang === 'ja';
  const T = ja
    ? { title: 'レジ', unit: 'JPYC', show: 'QR コードを出す', waiting: 'お客さまのスマホのカメラで読んでもらってください。お支払いを待っています…', paid: (a) => `${a} JPYC を受け取りました`, short: (got, want) => `金額が足りません。受け取り ${got} JPYC／ご請求 ${want} JPYC。商品を渡す前に確かめてください。`, offline: 'サーバーにつながりません。通信を確かめてください。お支払いが済んでいても、ここには出ません。', next: '次のお会計', cancel: 'やめる', cancelNote: 'この QR はあとからでも払えます。払われた場合は管理画面から返金できます。', memo: 'メモ（任意・お客さまに表示）', keyTitle: 'API キー', keyNote: 'レジ専用のキー（REGISTER_KEY）を使ってください。この端末に保存されます。管理画面のキーも使えますが、店頭の端末には勧めません。', save: '保存', wrong: 'キーが違います。', server: 'サーバーにつながりません。', clear: 'C', back: '←' }
    : { title: 'Register', unit: 'JPYC', show: 'Show QR code', waiting: 'Ask the customer to scan it with their phone camera. Waiting for the payment…', paid: (a) => `Received ${a} JPYC`, short: (got, want) => `Not enough. Received ${got} JPYC of ${want} JPYC. Check before you hand anything over.`, offline: 'Cannot reach the server. Check the connection: a payment made now will not show here.', next: 'Next sale', cancel: 'Cancel', cancelNote: 'This QR code can still be paid later. If it is, refund it from the dashboard.', memo: 'Memo (optional, shown to the customer)', keyTitle: 'API key', keyNote: 'Use the register key (REGISTER_KEY). It is kept on this device. The dashboard key works too, but should not sit on a counter.', save: 'Save', wrong: 'Wrong key.', server: 'Cannot reach the server.', clear: 'C', back: '←' };
  document.title = T.title;
  const BASE = location.pathname.replace(/\/register\/?$/, '').replace(/\/+$/, '');
  const API = BASE + '/v1';
  const KEY_NAME = 'yenrail.dashboard:' + location.host + BASE; // shared with the dashboard
  const app = document.getElementById('app');
  const h = (tag, attrs, ...kids) => {
    const e = document.createElement(tag);
    for (const [k, v] of Object.entries(attrs || {})) {
      if (k === 'onclick') e.addEventListener('click', v);
      else if (v != null && v !== false) e.setAttribute(k, v === true ? '' : v);
    }
    for (const c of kids.flat()) if (c != null) e.append(c);
    return e;
  };
  const show = (...kids) => app.replaceChildren(...kids.filter((k) => k != null));
  const fmt = (s) => Number(s).toLocaleString(ja ? 'ja-JP' : 'en-US');
  let key = null;
  let timer = null;

  async function call(path, body) {
    const r = await fetch(API + path, { method: body ? 'POST' : 'GET', cache: 'no-store', credentials: 'omit', headers: Object.assign({ authorization: 'Bearer ' + key }, body ? { 'content-type': 'application/json', 'idempotency-key': 'reg_' + Date.now() + '_' + Math.random().toString(36).slice(2) } : {}), body: body ? JSON.stringify(body) : undefined });
    if (r.status === 401) throw Object.assign(new Error(T.wrong), { auth: true });
    if (!r.ok) {
      let m = T.server;
      try { m = (await r.json()).error.message || m; } catch (e) { /* not JSON */ }
      throw new Error(m);
    }
    return r.json();
  }

  function keyScreen(err) {
    const input = h('input', { type: 'password', autocomplete: 'off', 'aria-label': T.keyTitle });
    show(h('h1', {}, T.title), h('div', { class: 'card' }, h('p', { class: 'note' }, T.keyTitle), input, h('p', { class: 'note' }, T.keyNote),
      h('button', { class: 'primary', onclick: () => { key = input.value.trim(); localStorage.setItem(KEY_NAME, key); entry(); } }, T.save), err ? h('div', { class: 'err' }, err) : null));
  }

  function entry(err) {
    clearInterval(timer);
    let digits = '';
    const amountEl = h('span', { 'data-amount': '' }, '0');
    const showBtn = h('button', { class: 'primary', 'data-action': 'show', disabled: true }, T.show);
    const memo = h('input', { class: 'memo', placeholder: T.memo, maxlength: '120', 'aria-label': T.memo });
    const update = () => {
      amountEl.textContent = fmt(digits || '0');
      showBtn.disabled = !digits || Number(digits) <= 0;
    };
    const press = (d) => () => {
      if (d === T.clear) digits = '';
      else if (d === T.back) digits = digits.slice(0, -1);
      else if (digits.length < 9) digits = (digits + d).replace(/^0+/, '');
      update();
    };
    const keys = ['1', '2', '3', '4', '5', '6', '7', '8', '9', T.clear, '0', T.back].map((d) => h('button', { type: 'button', 'data-key': d, onclick: press(d) }, d));
    showBtn.addEventListener('click', async () => {
      showBtn.disabled = true;
      try {
        const link = await call('/links', { amount: digits, memo: memo.value.trim() });
        qrScreen(link);
      } catch (e) {
        if (e.auth) return keyScreen(e.message);
        entry(e.message);
      }
    });
    show(h('h1', {}, T.title), h('div', { class: 'card' }, h('div', { class: 'amount' }, amountEl, h('span', { class: 'unit' }, T.unit)), h('div', { class: 'keys' }, keys)), memo, showBtn, err ? h('div', { class: 'err' }, err) : null);
    update();
  }

  function qrScreen(link) {
    const qr = qrcode(0, 'M');
    qr.addData(link.url);
    qr.make();
    const cancel = h('button', { class: 'secondary', onclick: () => entry() }, T.cancel);
    show(h('h1', {}, T.title), h('div', { class: 'card' }, h('div', { class: 'amount' }, fmt(link.amount), h('span', { class: 'unit' }, T.unit)),
      h('div', { class: 'qr' }, h('img', { src: qr.createDataURL(8, 2), alt: link.url, 'data-qr': '', 'data-url': link.url })), h('p', { class: 'note' }, T.waiting)), cancel, h('p', { class: 'note' }, T.cancelNote));
    // the link's payments, read every 2 seconds until one is on chain
    const offline = h('div', { class: 'err', 'data-offline': '', hidden: true }, T.offline);
    app.append(offline);
    let misses = 0;
    timer = setInterval(async () => {
      try {
        const l = await call('/links/' + encodeURIComponent(link.id));
        misses = 0;
        offline.hidden = true;
        if (l && l.count > 0) {
          clearInterval(timer);
          // what reached the shop, against what was asked: a customer can change the amount in the link
          const enough = Number(l.total) >= Number(link.amount);
          show(h('h1', {}, T.title), enough ? h('div', { class: 'paid', 'data-paid': '' }, T.paid(fmt(l.total))) : h('div', { class: 'err', 'data-short': '' }, T.short(fmt(l.total), fmt(link.amount))), h('button', { class: 'primary', onclick: () => entry() }, T.next));
        }
      } catch (e) {
        if (e.auth) { clearInterval(timer); return keyScreen(e.message); }
        if (++misses >= 3) offline.hidden = false; // six seconds without an answer
      }
    }, 2000);
  }

  // a key handed over in the address (#key=...) is kept on this device and taken out of the address
  const m = location.hash.match(/^#key=(.+)$/);
  if (m) {
    localStorage.setItem(KEY_NAME, decodeURIComponent(m[1]));
    history.replaceState(null, '', location.pathname + location.search);
  }
  key = localStorage.getItem(KEY_NAME);
  if (key) entry();
  else keyScreen();
})();
