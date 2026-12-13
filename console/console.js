// The hosted console (server/hosted.cjs): signs the person in with a passkey, picks the account, and adds its pages to
// the dashboard template (dashboard/app.js) through window.YenrailDashboard: settings, members, the plan, the audit
// log and the person's own passkeys. Plain DOM; every value from the server is put in the page as text.
(function () {
  'use strict';
  const LANG = (new URLSearchParams(location.search).get('lang') || navigator.language || 'en').toLowerCase().startsWith('ja') ? 'ja' : 'en';
  const LOCALE = LANG === 'ja' ? 'ja-JP' : 'en-US';
  const STR = {
    ja: {
      brand: 'お店の管理画面',
      signin: {
        lead: 'パスワードはありません。指紋・顔・PIN でログインします。', go: 'ログイン',
        newTitle: 'はじめての方', name: 'お名前（一緒に使う人に見えます）', create: '新規登録',
        inviteNote: '招待を受けるには、ログインするか新規登録してください。', cancelled: '取り消されました。もう一度どうぞ。', unknown: 'このパスキーは登録されていません。新規登録してください。',
        unsupported: 'このブラウザはパスキーに対応していません。',
      },
      invite: { title: (n) => `「${n}」への招待`, role: (r) => `役割: ${r}`, join: '参加', later: 'あとで', bad: { unknown: 'この招待リンクは使えません（使用済み・取り消し・入力の誤り）。', expired: '招待リンクの期限が切れています。新しいリンクを頼んでください。', plan: 'この組織のプランが切れているため、今は参加できません。', member: 'すでにこの組織のメンバーです。' } },
      start: {
        title: 'お店を始める', lead: '支払いは、ここで入れたウォレットに直接届きます。こちらでお金を預かることはありません。',
        name: 'お店の名前', payee: '受け取るウォレット（0x…）', fromWallet: '財布から読み込む', newWallet: '財布を作る',
        kind: '使い方', personal: '個人（無料）', personalNote: '1 人で使います。', org: '組織', orgNote: (p, d) => `メンバーと使います。1 人 ${p} / 30 日。最初の ${d} 日は無料です。`,
        create: '作成', invited: '招待された方は、届いたリンクを開いてください。',
      },
      lapsed: { title: (n) => `「${n}」のプランが切れています`, lead: 'オーナーがプランを更新すると、また入れるようになります。お店の支払い・API・Webhook は止まっていません。', other: 'ほかのお店' },
      nav: { settings: '設定', members: 'メンバー', plan: 'プラン', audit: '操作の記録', you: 'あなた' },
      kind: { personal: '個人', org: '組織' },
      role: { owner: 'オーナー', admin: '管理者', viewer: '閲覧のみ' },
      newOrg: '組織を作る', logout: 'ログアウト', open: '開く', current: '表示中',
      settings: {
        shop: 'お店', name: '名前', save: '保存',
        payee: '受け取るウォレット', payeeNote: '支払いはこのウォレットに直接届きます。', change: '変更', newPayee: '新しいウォレット（0x…）',
        payeeOwner: '変えられるのはオーナーだけです。変える前にパスキーでもう一度確かめます。', former: '前のウォレットに届いた支払いも、一覧に残ります。',
        payeeWarn: '受け取るウォレットを変えますか？変えた後に作った請求から、新しいウォレットに届きます。前に作った未払いの請求は払えなくなるので、作り直してください。',
        perOrder: '注文ごとに別のアドレスで受け取る', perOrderOn: '注文ごと（客の ID を渡したときは客ごと）に別のアドレスで受け取っています。客には自分の支払いしか見えません。売上の一覧には全部出ます。',
        perOrderOff: 'いまは上のウォレット 1 つで受け取っています。そのアドレスを見た人には、ほかの客の支払いも見えます。', payeeKeyField: '受け取り用の鍵（xpub）',
        perOrderHow: '鍵は scripts/receiving-key.cjs で作ります。お金を動かせる言葉（復元フレーズ）はここに入れないでください。届いたお金を 1 か所に集めるのは scripts/sweep.cjs です。',
        perOrderStop: '注文ごとをやめる', perOrderStopAsk: '注文ごとの受け取りをやめて、上のウォレット 1 つに戻しますか？これまでのアドレスに届いた売上は一覧に残ります。',
        keys: 'API の鍵', keysNote: 'お店のサーバーや表計算から API を使うための鍵です。作った時に一度だけ表示します。',
        keyName: '名前（何に使うか）', keyKind: '種類', full: 'すべて', read: '読むだけ', create: '作成', revoke: '無効にする', revokeAsk: (n) => `「${n}」を無効にしますか？この鍵を使っているところは動かなくなります。`,
        lastUsed: (t) => `最後に使った日時 ${t}`, never: 'まだ使われていません', none: 'まだありません',
        secret: 'この画面を離れると、二度と表示されません。今コピーしてください。', done: '閉じる',
        rotate: '署名の鍵を作り直す', rotateAsk: '署名の鍵を作り直しますか？24 時間は新しい鍵と前の鍵の両方で署名するので、その間に受け取る側を新しい鍵に替えてください。', hookRotated: '新しい鍵です。24 時間のうちに受け取る側を替えてください。', hookOverlap: (t) => `${t} まで前の鍵でも署名します`,
        hooks: 'Webhook', hooksNote: '支払いのたびに、ここに署名つきの知らせを送ります。届くかどうかは API のページで試せます。', url: '送り先（https://…）', add: '追加', remove: '削除', removeAsk: (u) => `${u} を削除しますか？`,
        hookSecret: '署名の鍵です。受け取る側で知らせを確かめるのに使います。',
        viewer: '閲覧のみの役割です。変えられるのは管理者とオーナーです。',
      },
      members: {
        title: 'メンバー', seats: (u, s) => `${s} 席のうち ${u} 席を使用中（招待中を含む）`, morePlan: '席を足す',
        since: (t) => `${t} から`, you: 'あなた', remove: '外す', leave: '退出', removeAsk: (n) => `${n} さんを外しますか？`, leaveAsk: 'この組織から退出しますか？',
        invite: '招待', inviteNote: 'リンクを作って、一緒に使う人に送ります。リンクは 1 回だけ、7 日間使えます。', make: '招待リンクを作成', revoke: '取り消し',
        pending: '招待中', expires: (t) => `${t} まで`, by: (n) => `作成: ${n}`,
        personal: '個人のお店は 1 人で使います。メンバーと使うには、組織を作ります。',
      },
      plan: {
        title: 'プラン', price: (p) => `1 人 ${p} / 30 日`,
        status: { trial: (t) => `お試し期間中（${t} まで）`, active: (t) => `${t} まで支払い済み`, grace: (t) => `期限切れ（${t} まで今のまま使えます）`, lapsed: 'プランが切れています' },
        seats: '席の数', months: '期間', m1: '30 日', m12: '360 日', m0: '席だけ変える', estimate: '見積もり',
        quote: (a) => `お支払い ${a}`, credit: (c) => `残りの期間の分（${c}）を差し引いています。`, until: (t) => `新しい期限 ${t}`,
        pay: '支払う', payNote: 'パスキーの財布から、運営のウォレットに直接払います。', paid: '支払いを受け取りました。',
        receipts: '支払いの記録', none: 'まだありません', seatsLabel: (n) => `${n} 席`, ownerOnly: 'プランを変えられるのはオーナーだけです。',
        personal: '個人のお店は無料です。',
        rule: 'プランが切れても、お店の支払い・API・Webhook は止まりません。止まるのは、最初のオーナー以外のメンバーのログインと、新しい招待です。',
      },
      audit: { title: '操作の記録', none: 'まだありません', system: '自動', deleted: '削除されたユーザー' },
      act: {
        'account.created': (d) => (d.kind === 'org' ? '組織を作成' : 'お店を作成'), 'account.renamed': (d) => `名前を変更（${d.from} → ${d.to}）`,
        'payee.changed': (d) => `受け取るウォレットを変更（${sh(d.from)} → ${sh(d.to)}）`, 'payee_key.set': () => '注文ごとの受け取りの鍵を設定', 'webhook.rotated': (d) => `Webhook の署名の鍵を作り直した（${d.url}）`, 'payee_key.removed': () => '注文ごとの受け取りをやめた', 'key.created': (d) => `API の鍵を作成（${d.name}・${d.kind === 'read' ? '読むだけ' : 'すべて'}）`,
        'key.revoked': (d) => `API の鍵を無効に（${d.name}）`, 'webhook.added': (d) => `Webhook を追加（${d.url}）`, 'webhook.removed': (d) => `Webhook を削除（${d.url}）`,
        'member.invited': (d) => `招待リンクを作成（${role(d.role)}）`, 'member.invite_revoked': () => '招待リンクを取り消し', 'member.joined': (d) => `参加（${role(d.role)}）`,
        'member.role': (d) => `役割を変更（${d.member || T.audit.deleted}: ${role(d.from)} → ${role(d.to)}）`, 'member.removed': (d) => `メンバーを外す（${d.member || T.audit.deleted}）`, 'member.left': () => '退出',
        'plan.checkout': (d) => `プランの請求を作成（${fmtAmount(d.amount, 'JPYC')}・${d.seats} 席）`, 'plan.paid': (d) => `プランの支払い（${fmtAmount(d.amount, 'JPYC')}・${d.seats} 席・${day(d.until)} まで）`,
      },
      you: {
        others: 'ほかの端末のログインを終える', othersAsk: 'この端末以外のログインをすべて終えますか？',
        deleteTitle: 'ユーザーを削除する', deleteBlocked: 'あなたが最後のオーナーのお店があります。先にほかの人をオーナーにしてください。', deleteBtn: 'ユーザーを削除', deleteAsk: 'このユーザーを削除しますか？名前・パスキー・ログインが消え、元に戻せません。',
        deleteNote: '名前・パスキー・ログインの記録を消します。操作の記録には ID だけが残り、名前は出なくなります。最後のオーナーになっているお店がある時は、先にほかの人をオーナーにしてください。',
        passkeys: 'パスキー', passkeysNote: '別の端末でもログインできるように、パスキーを足せます。', add: 'パスキーを追加', remove: '削除', removeAsk: 'このパスキーを削除しますか？',
        created: (t) => `作成 ${t}`, used: (t) => `最後に使った日時 ${t}`, synced: '同期あり',
        orgTitle: '組織を作る', orgName: '組織の名前', orgPayee: '受け取るウォレット（0x…）', orgCreate: '作成', orgNote: (p, d, s) => `1 人 ${p} / 30 日。最初の ${d} 日は ${s} 席まで無料です。`,
        accounts: 'あなたのお店',
      },
      banner: {
        trial: (n, t) => `お試し期間はあと ${n} 日です（${t} まで）。`, grace: (t) => `プランの期限が切れています。${t} を過ぎると、最初のオーナー以外は入れなくなります。`,
        lapsed: 'プランが切れています。ほかのメンバーは入れません。お店の支払い・API・Webhook は動いています。', payee: (t, n) => `受け取るウォレットが ${t} に変わりました（変えた人: ${n}）。`, toPlan: 'プランを見る',
      },
      error: 'うまくいきませんでした: ',
    },
    en: {
      brand: 'Shop dashboard',
      signin: {
        lead: 'No password: sign in with your fingerprint, face or PIN.', go: 'Sign in',
        newTitle: 'New here', name: 'Your name (people you work with see it)', create: 'Sign up',
        inviteNote: 'Sign in or sign up to accept the invitation.', cancelled: 'Cancelled. Try again.', unknown: 'This passkey is not registered here. Sign up first.',
        unsupported: 'This browser does not support passkeys.',
      },
      invite: { title: (n) => `Invitation to ${n}`, role: (r) => `Role: ${r}`, join: 'Join', later: 'Not now', bad: { unknown: 'This invitation cannot be used (used, revoked or mistyped).', expired: 'This invitation has expired. Ask for a new link.', plan: 'This organization\'s plan has ended, so nobody can join right now.', member: 'You are already a member.' } },
      start: {
        title: 'Start a shop', lead: 'Payments go straight to the wallet you enter here. Nobody here holds your money.',
        name: 'Shop name', payee: 'Wallet to receive payments (0x…)', fromWallet: 'Read from wallet', newWallet: 'Make a wallet',
        kind: 'Plan', personal: 'Personal (free)', personalNote: 'For one person.', org: 'Organization', orgNote: (p, d) => `For a team. ${p} per member per 30 days. The first ${d} days are free.`,
        create: 'Create', invited: 'Invited? Open the link you were sent.',
      },
      lapsed: { title: (n) => `${n}: the plan has ended`, lead: 'When an owner renews the plan you can come back in. The shop\'s payments, API and webhooks have not stopped.', other: 'Other shops' },
      nav: { settings: 'Settings', members: 'Members', plan: 'Plan', audit: 'Audit log', you: 'You' },
      kind: { personal: 'Personal', org: 'Organization' },
      role: { owner: 'Owner', admin: 'Admin', viewer: 'Viewer' },
      newOrg: 'New organization', logout: 'Sign out', open: 'Open', current: 'Current',
      settings: {
        shop: 'Shop', name: 'Name', save: 'Save',
        payee: 'Receiving wallet', payeeNote: 'Payments land in this wallet directly.', change: 'Change', newPayee: 'New wallet (0x…)',
        payeeOwner: 'Only an owner can change it, after confirming with a passkey.', former: 'Payments to earlier wallets stay in the lists.',
        payeeWarn: 'Change the receiving wallet? Invoices made after the change pay the new wallet. Unpaid invoices made before it can no longer be paid; make them again.',
        perOrder: 'An address per order', perOrderOn: 'Each order (or each customer, when you pass a customer id) is paid to an address of its own. A buyer sees only their own payments; your lists show all of them.',
        perOrderOff: 'Payments go to the one wallet above. Anyone who looks it up sees the payments of every customer.', payeeKeyField: 'Receiving key (xpub)',
        perOrderHow: 'Make the key with scripts/receiving-key.cjs. Never paste a recovery phrase here. scripts/sweep.cjs gathers the money in one place.',
        perOrderStop: 'Stop using an address per order', perOrderStopAsk: 'Go back to the one wallet above? Sales to the earlier addresses stay in the lists.',
        keys: 'API keys', keysNote: 'Keys for your server or spreadsheet to use the API. Each is shown once, when it is made.',
        keyName: 'Name (what it is for)', keyKind: 'Type', full: 'Full', read: 'Read only', create: 'Create', revoke: 'Revoke', revokeAsk: (n) => `Revoke "${n}"? Whatever uses it stops working.`,
        lastUsed: (t) => `Last used ${t}`, never: 'Never used', none: 'None yet',
        secret: 'You will not see this again after you leave this page. Copy it now.', done: 'Close',
        rotate: 'New signing secret', rotateAsk: 'Make a new signing secret? For 24 hours notices are signed with both the new and the old one; switch your server over in that time.', hookRotated: 'The new secret. Switch your server over within 24 hours.', hookOverlap: (t) => `Also signed with the old secret until ${t}`,
        hooks: 'Webhooks', hooksNote: 'A signed notice is sent here for every payment. Try a delivery on the API page.', url: 'Endpoint (https://…)', add: 'Add', remove: 'Remove', removeAsk: (u) => `Remove ${u}?`,
        hookSecret: 'The signing secret: your endpoint uses it to check each notice.',
        viewer: 'Your role is viewer. Admins and owners can change settings.',
      },
      members: {
        title: 'Members', seats: (u, s) => `${u} of ${s} seats in use (including open invitations)`, morePlan: 'Add seats',
        since: (t) => `since ${t}`, you: 'you', remove: 'Remove', leave: 'Leave', removeAsk: (n) => `Remove ${n}?`, leaveAsk: 'Leave this organization?',
        invite: 'Invite', inviteNote: 'Make a link and send it to the person. It works once, for 7 days.', make: 'Create invite link', revoke: 'Revoke',
        pending: 'Open invitations', expires: (t) => `until ${t}`, by: (n) => `by ${n}`,
        personal: 'A personal shop is for one person. Make an organization to work with others.',
      },
      plan: {
        title: 'Plan', price: (p) => `${p} per member per 30 days`,
        status: { trial: (t) => `Trial until ${t}`, active: (t) => `Paid until ${t}`, grace: (t) => `Expired (everything works until ${t})`, lapsed: 'The plan has ended' },
        seats: 'Seats', months: 'Period', m1: '30 days', m12: '360 days', m0: 'Seats only', estimate: 'Quote',
        quote: (a) => `To pay: ${a}`, credit: (c) => `What is left of the time paid (${c}) is taken off.`, until: (t) => `New end date ${t}`,
        pay: 'Pay', payNote: 'Paid from your passkey wallet straight to the operator\'s wallet.', paid: 'Payment received.',
        receipts: 'Payments', none: 'None yet', seatsLabel: (n) => `${n} seats`, ownerOnly: 'Only an owner can change the plan.',
        personal: 'Personal shops are free.',
        rule: 'If the plan ends, the shop\'s payments, API and webhooks keep working. What stops: sign-in for members other than the first owner, and new invitations.',
      },
      audit: { title: 'Audit log', none: 'Nothing yet', system: 'System', deleted: 'Deleted user' },
      act: {
        'account.created': (d) => (d.kind === 'org' ? 'Created the organization' : 'Created the shop'), 'account.renamed': (d) => `Renamed (${d.from} → ${d.to})`,
        'payee.changed': (d) => `Changed the receiving wallet (${sh(d.from)} → ${sh(d.to)})`, 'payee_key.set': () => 'Set the per-order receiving key', 'webhook.rotated': (d) => `Made a new webhook signing secret (${d.url})`, 'payee_key.removed': () => 'Stopped receiving at an address per order', 'key.created': (d) => `Created an API key (${d.name}, ${d.kind === 'read' ? 'read only' : 'full'})`,
        'key.revoked': (d) => `Revoked an API key (${d.name})`, 'webhook.added': (d) => `Added a webhook (${d.url})`, 'webhook.removed': (d) => `Removed a webhook (${d.url})`,
        'member.invited': (d) => `Created an invite link (${role(d.role)})`, 'member.invite_revoked': () => 'Revoked an invite link', 'member.joined': (d) => `Joined (${role(d.role)})`,
        'member.role': (d) => `Changed a role (${d.member || T.audit.deleted}: ${role(d.from)} → ${role(d.to)})`, 'member.removed': (d) => `Removed a member (${d.member || T.audit.deleted})`, 'member.left': () => 'Left',
        'plan.checkout': (d) => `Created a plan invoice (${fmtAmount(d.amount, 'JPYC')}, ${d.seats} seats)`, 'plan.paid': (d) => `Paid the plan (${fmtAmount(d.amount, 'JPYC')}, ${d.seats} seats, until ${day(d.until)})`,
      },
      you: {
        others: 'Sign out other devices', othersAsk: 'End every sign-in except this one?',
        deleteTitle: 'Delete your user', deleteBlocked: 'You are the last owner of a shop. Make someone else owner first.', deleteBtn: 'Delete user', deleteAsk: 'Delete this user? Your name, passkeys and sign-ins are removed. This cannot be undone.',
        deleteNote: 'Removes your name, passkeys and sign-ins. The audit log keeps only an id, which then shows no name. If you are the last owner of a shop, make someone else owner first.',
        passkeys: 'Passkeys', passkeysNote: 'Add a passkey to sign in from another device too.', add: 'Add passkey', remove: 'Remove', removeAsk: 'Remove this passkey?',
        created: (t) => `Created ${t}`, used: (t) => `Last used ${t}`, synced: 'Synced',
        orgTitle: 'New organization', orgName: 'Organization name', orgPayee: 'Wallet to receive payments (0x…)', orgCreate: 'Create', orgNote: (p, d, s) => `${p} per member per 30 days. The first ${d} days are free for up to ${s} seats.`,
        accounts: 'Your shops',
      },
      banner: {
        trial: (n, t) => `${n} days left in the trial (until ${t}).`, grace: (t) => `The plan has expired. After ${t}, only the first owner can sign in.`,
        lapsed: 'The plan has ended. Other members cannot sign in. Payments, the API and webhooks are working.', payee: (t, n) => `The receiving wallet changed on ${t} (by ${n}).`, toPlan: 'View plan',
      },
      error: 'That did not work: ',
    },
  };
  const T = STR[LANG];
  const role = (r) => T.role[r] || r;
  const sh = (a) => (a ? String(a).slice(0, 6) + '…' + String(a).slice(-4) : '—');
  const day = (t) => new Intl.DateTimeFormat(LOCALE, { year: 'numeric', month: LANG === 'ja' ? 'numeric' : 'short', day: 'numeric' }).format(new Date(t));
  const stamp = (t) => new Intl.DateTimeFormat(LOCALE, { month: LANG === 'ja' ? 'numeric' : 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' }).format(new Date(t));
  const fmtAmount = (s, c) => {
    const [i, f] = String(s).split('.');
    return i.replace(/\B(?=(\d{3})+(?!\d))/g, ',') + (f ? '.' + f : '') + (c ? ' ' + c : '');
  };
  const langQ = LANG === 'ja' ? '&lang=ja' : '';
  const accountUrl = (id) => '/?account=' + encodeURIComponent(id) + langQ;

  // ───────── DOM (the same small helper as the dashboard) ─────────
  function h(tag, attrs, ...kids) {
    const el = document.createElement(tag);
    for (const [k, v] of Object.entries(attrs || {})) {
      if (v == null || v === false) continue;
      if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
      else if (k === 'class') el.className = v;
      else if (k === 'value') el.value = v;
      else el.setAttribute(k, v === true ? '' : v);
    }
    for (const c of kids.flat(Infinity)) if (c != null && c !== false) el.append(c instanceof Node ? c : String(c));
    return el;
  }
  const root = document.getElementById('root');

  // ───────── The console's server ─────────
  const C = { me: null, account: null, view: null, secret: null, flash: null, error: null, pay: null, payEl: null, quote: null };
  async function api(method, path, body) {
    const r = await fetch(path, {
      method, credentials: 'same-origin', cache: 'no-store', body: body ? JSON.stringify(body) : undefined,
      headers: Object.assign({ 'x-yenrail-console': '1' }, C.account ? { 'x-yenrail-account': C.account } : {}, body ? { 'content-type': 'application/json' } : {}),
    });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) {
      const e = (j && j.error) || {};
      throw Object.assign(new Error(e.message || 'HTTP ' + r.status), { status: r.status, code: e.code, server: true, auth: r.status === 401 && e.code === 'signed_out', lapsed: r.status === 402 });
    }
    return j;
  }

  // ───────── Passkeys in the browser ─────────
  const enc = (buf) => btoa(String.fromCharCode(...new Uint8Array(buf))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  const dec = (s) => Uint8Array.from(atob(s.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (s.length % 4)) % 4)), (c) => c.charCodeAt(0));
  async function makePasskey(options) {
    const cred = await navigator.credentials.create({ publicKey: Object.assign({}, options, {
      challenge: dec(options.challenge), user: Object.assign({}, options.user, { id: dec(options.user.id) }),
      excludeCredentials: (options.excludeCredentials || []).map((c) => ({ type: c.type, id: dec(c.id) })),
    }) });
    return { id: cred.id, type: cred.type, response: { clientDataJSON: enc(cred.response.clientDataJSON), attestationObject: enc(cred.response.attestationObject) } };
  }
  async function usePasskey(options) {
    const cred = await navigator.credentials.get({ publicKey: Object.assign({}, options, {
      challenge: dec(options.challenge), allowCredentials: (options.allowCredentials || []).map((c) => ({ type: c.type, id: dec(c.id) })),
    }) });
    const r = cred.response;
    return { id: cred.id, type: cred.type, response: { clientDataJSON: enc(r.clientDataJSON), authenticatorData: enc(r.authenticatorData), signature: enc(r.signature), userHandle: r.userHandle ? enc(r.userHandle) : null } };
  }
  const deviceName = () => {
    const ua = navigator.userAgent;
    return /iPhone/.test(ua) ? 'iPhone' : /iPad/.test(ua) ? 'iPad' : /Android/.test(ua) ? 'Android' : /Mac/.test(ua) ? 'Mac' : /Windows/.test(ua) ? 'Windows' : 'Passkey';
  };
  const passkeyError = (e) => (e && (e.name === 'NotAllowedError' || e.name === 'AbortError') ? T.signin.cancelled : e && e.code === 'unknown_passkey' ? T.signin.unknown : T.error + ((e && e.message) || e));
  async function reauth() {
    const s = await api('POST', '/auth/reauth/start');
    await api('POST', '/auth/reauth/finish', { flow: s.flow, credential: await usePasskey(s.options) });
  }
  /** Run an action that may need a fresh passkey first (changing the wallet). */
  async function withReauth(fn) {
    try {
      return await fn();
    } catch (e) {
      if (e.code !== 'reauth_required') throw e;
      await reauth();
      return fn();
    }
  }

  // ───────── Pages before the dashboard ─────────
  const page = (...kids) => root.replaceChildren(h('div', { class: 'login' }, h('div', { class: 'card console-card' }, ...kids)));
  const errLine = () => (C.error ? h('p', { class: 'err', role: 'alert' }, C.error) : null);

  function signInPage() {
    const supported = !!(window.PublicKeyCredential && navigator.credentials);
    const nameIn = h('input', { class: 'input', autocomplete: 'name', maxlength: 60, 'aria-label': T.signin.name, placeholder: T.signin.name });
    const busy = (b) => {
      for (const el of root.querySelectorAll('button')) el.disabled = b;
    };
    const signIn = async () => {
      busy(true);
      C.error = null;
      try {
        const s = await api('POST', '/auth/login/start');
        C.me = await api('POST', '/auth/login/finish', { flow: s.flow, credential: await usePasskey(s.options) });
        return afterSignIn();
      } catch (e) {
        C.error = passkeyError(e);
      }
      signInPage();
    };
    const signUp = async (ev) => {
      ev.preventDefault();
      if (!nameIn.value.trim()) return nameIn.focus();
      busy(true);
      C.error = null;
      try {
        const s = await api('POST', '/auth/register/start', { name: nameIn.value.trim() });
        C.me = await api('POST', '/auth/register/finish', { flow: s.flow, credential: await makePasskey(s.options), passkeyName: deviceName() });
        return afterSignIn();
      } catch (e) {
        C.error = passkeyError(e);
      }
      signInPage();
    };
    page(
      h('h1', {}, T.brand),
      sessionStorage.getItem('yr.invite') ? h('p', { class: 'note' }, T.signin.inviteNote) : null,
      supported ? null : h('p', { class: 'err' }, T.signin.unsupported),
      h('p', { class: 'note' }, T.signin.lead),
      h('button', { class: 'btn primary', type: 'button', onclick: signIn, disabled: !supported }, T.signin.go),
      errLine(),
      h('form', { class: 'stack sep', onsubmit: signUp }, h('h2', {}, T.signin.newTitle), nameIn, h('button', { class: 'btn', type: 'submit', disabled: !supported }, T.signin.create)),
    );
  }

  async function invitePage(token) {
    let info;
    try {
      info = await api('GET', '/invites/info?token=' + encodeURIComponent(token));
    } catch (e) {
      info = { valid: false, reason: 'unknown' };
    }
    const later = () => {
      sessionStorage.removeItem('yr.invite');
      afterSignIn();
    };
    const join = async () => {
      try {
        C.me = await api('POST', '/invites/accept', { token });
        sessionStorage.removeItem('yr.invite');
        localStorage.setItem('yr.account', info.account.id);
        return afterSignIn(info.account.id);
      } catch (e) {
        C.error = T.error + e.message;
        invitePage(token);
      }
    };
    page(
      h('h1', {}, info.account ? T.invite.title(info.account.name) : T.brand),
      info.account ? h('p', { class: 'note' }, T.invite.role(role(info.role))) : null,
      info.valid ? null : h('p', { class: 'err' }, T.invite.bad[info.reason] || T.invite.bad.unknown),
      errLine(),
      h('div', { class: 'row' }, info.valid ? h('button', { class: 'btn primary', type: 'button', onclick: join }, T.invite.join) : null, h('button', { class: 'btn', type: 'button', onclick: later }, T.invite.later)),
    );
  }

  const F = { name: '', payee: '', kind: 'personal', keyName: '', keyKind: 'full', hookUrl: '', inviteRole: 'viewer', seats: null, months: 1, orgName: '', orgPayee: '', newPayee: '', payeeKey: '', shopName: null };
  // the passkey wallet gives its address when asked (it shows the request to the person first)
  async function walletAddress() {
    const w = Yenrail.passkeyWallet({ url: C.me.walletUrl });
    w.open();
    const [a] = await w.request({ method: 'eth_requestAccounts' });
    return a;
  }

  function startPage() {
    const p = C.me.price;
    const nameIn = h('input', { class: 'input', maxlength: 60, required: true, value: F.name, oninput: (e) => (F.name = e.target.value) });
    const payeeIn = h('input', { class: 'input mono', required: true, spellcheck: 'false', autocomplete: 'off', placeholder: '0x…', value: F.payee, oninput: (e) => (F.payee = e.target.value) });
    const radio = (v, title, note) => h('label', { class: 'choice' }, h('input', { type: 'radio', name: 'kind', value: v, checked: F.kind === v, onchange: () => (F.kind = v) }), h('span', {}, h('b', {}, title), h('span', { class: 'small' }, note)));
    const submit = async (ev) => {
      ev.preventDefault();
      C.error = null;
      try {
        const r = await api('POST', '/console/accounts', { kind: F.kind, name: F.name, payee: F.payee.trim() });
        C.me = r;
        return afterSignIn(r.created);
      } catch (e) {
        C.error = T.error + e.message;
        startPage();
      }
    };
    page(
      h('h1', {}, T.start.title),
      h('p', { class: 'note' }, T.start.lead),
      h('form', { class: 'stack', onsubmit: submit },
        h('label', { class: 'field' }, T.start.name, nameIn),
        h('label', { class: 'field' }, T.start.payee, payeeIn),
        C.me.walletUrl ? h('div', { class: 'row' },
          h('button', { class: 'btn', type: 'button', onclick: async () => {
            try {
              F.payee = await walletAddress();
              startPage();
            } catch (e) { /* the wallet was closed */ }
          } }, T.start.fromWallet),
          h('a', { class: 'linkish', href: C.me.walletUrl, target: '_blank', rel: 'noopener' }, T.start.newWallet)) : null,
        h('fieldset', { class: 'choices' }, h('legend', {}, T.start.kind), radio('personal', T.start.personal, T.start.personalNote), radio('org', T.start.org, T.start.orgNote(fmtAmount(p.seat, p.currency), p.trialDays))),
        errLine(),
        h('button', { class: 'btn primary', type: 'submit' }, T.start.create)),
      h('p', { class: 'small' }, T.start.invited),
      h('button', { class: 'linkish', type: 'button', onclick: logout }, T.logout),
    );
  }

  function lapsedPage(acc) {
    const others = C.me.accounts.filter((a) => a.id !== acc.id && !a.lapsed);
    page(
      h('h1', {}, T.lapsed.title(acc.name)),
      h('p', { class: 'note' }, T.lapsed.lead),
      others.length ? h('div', { class: 'stack' }, h('h2', {}, T.lapsed.other), others.map((a) => h('a', { class: 'linkish', href: accountUrl(a.id) }, a.name))) : null,
      h('button', { class: 'linkish', type: 'button', onclick: logout }, T.logout),
    );
  }

  async function logout() {
    try {
      await api('POST', '/auth/logout');
    } catch (e) { /* signed out anyway */ }
    localStorage.removeItem('yr.account');
    location.href = '/' + (LANG === 'ja' ? '?lang=ja' : '');
  }

  // ───────── Pages inside the dashboard ─────────
  let ctxNow = null; // the dashboard's helpers, from its last call
  const acct = () => (ctxNow && ctxNow.state.data.account) || C.view;
  const refresh = () => {
    if (!ctxNow) return;
    ctxNow.state.raw = null; // draw again even if the payments did not change
    ctxNow.load();
  };
  const redraw = () => ctxNow && ctxNow.render();
  const can = (a) => ({ manage: !!a && (a.you.role === 'owner' || a.you.role === 'admin'), own: !!a && a.you.role === 'owner' });
  async function act(fn) {
    C.error = null;
    C.flash = null;
    try {
      await fn();
    } catch (e) {
      if (e.auth) return location.reload();
      C.error = e.name === 'NotAllowedError' || e.name === 'AbortError' ? T.signin.cancelled : T.error + e.message;
    }
    redraw();
    refresh();
  }
  const card = (title, ...kids) => h('section', { class: 'card stack' }, title ? h('h2', {}, title) : null, ...kids);
  const input = (key, attrs = {}) => h('input', Object.assign({ class: 'input', value: F[key] == null ? '' : F[key], 'data-focus': 'c:' + key, oninput: (e) => (F[key] = e.target.value) }, attrs));
  const secretBox = (kind) => (C.secret && C.secret.kind === kind ? h('div', { class: 'made secret' },
    h('span', { class: 'mono' }, C.secret.text), ctxNow.copyBtn(C.secret.text),
    h('span', { class: 'small' }, C.secret.note),
    h('button', { class: 'linkish', type: 'button', onclick: () => {
      C.secret = null;
      redraw();
    } }, T.settings.done)) : null);
  const errBox = () => (C.error ? h('p', { class: 'err', role: 'alert' }, C.error) : null);
  const ask = (text) => window.confirm(text);
  const head = (title, ...right) => h('div', { class: 'head' }, h('h1', {}, title), ...right);
  const loadingView = (ctx) => h('p', { class: 'note' }, ctx.T.loading);

  function settingsView(ctx) {
    ctxNow = ctx;
    const a = acct();
    if (!a) return loadingView(ctx);
    const { manage, own } = can(a);
    if (F.shopName == null) F.shopName = a.name;
    const s = T.settings;
    return h('div', { class: 'view' },
      head(T.nav.settings),
      errBox(),
      manage ? null : h('p', { class: 'note' }, s.viewer),
      card(s.shop,
        manage ? h('form', { class: 'row', onsubmit: (e) => {
          e.preventDefault();
          act(() => api('POST', '/console/account/name', { name: F.shopName }));
        } }, h('label', { class: 'field grow' }, s.name, input('shopName', { maxlength: 60, required: true })), h('button', { class: 'btn', type: 'submit' }, s.save)) : h('p', {}, a.name)),
      card(s.payee,
        h('p', { class: 'addr big-addr' }, h('span', { class: 'mono' }, a.payee), ctx.copyBtn(a.payee)),
        h('p', { class: 'note' }, s.payeeNote + (a.formerPayees.length ? ' ' + s.former : '')),
        own ? h('form', { class: 'row', onsubmit: (e) => {
          e.preventDefault();
          if (!ask(s.payeeWarn)) return;
          act(async () => {
            await withReauth(() => api('POST', '/console/account/payee', { payee: F.newPayee.trim() }));
            F.newPayee = '';
          });
        } }, h('label', { class: 'field grow' }, s.newPayee, input('newPayee', { class: 'input mono', spellcheck: 'false', autocomplete: 'off', placeholder: '0x…', required: true })), h('button', { class: 'btn', type: 'submit' }, s.change)) : h('p', { class: 'small' }, s.payeeOwner)),
      card(s.perOrder,
        h('p', { class: 'note' }, a.receiving === 'per_order' ? s.perOrderOn : s.perOrderOff),
        a.payeeKey ? h('p', { class: 'addr' }, h('span', { class: 'mono small' }, a.payeeKey.slice(0, 16) + '…' + a.payeeKey.slice(-8))) : null,
        own ? h('form', { class: 'row', onsubmit: (e) => {
          e.preventDefault();
          act(async () => {
            await withReauth(() => api('POST', '/console/account/payee-key', { payeeKey: (F.payeeKey || '').trim() }));
            F.payeeKey = '';
          });
        } }, h('label', { class: 'field grow' }, s.payeeKeyField, input('payeeKey', { class: 'input mono', spellcheck: 'false', autocomplete: 'off', placeholder: 'xpub…', required: true })), h('button', { class: 'btn', type: 'submit' }, s.save)) : null,
        own && a.payeeKey ? h('button', { class: 'linkish danger', type: 'button', onclick: () => ask(s.perOrderStopAsk) && act(() => withReauth(() => api('POST', '/console/account/payee-key', { payeeKey: '' }))) }, s.perOrderStop) : null,
        h('p', { class: 'small' }, s.perOrderHow)),
      manage ? card(s.keys,
        h('p', { class: 'note' }, s.keysNote),
        a.keys.length ? h('ul', { class: 'rows' }, a.keys.map((k) => h('li', {},
          h('div', {}, h('b', {}, k.name), h('span', { class: 'small' }, `${k.kind === 'read' ? s.read : s.full} · ${k.prefix}… · ${k.lastUsedAt ? s.lastUsed(stamp(k.lastUsedAt)) : s.never}`)),
          h('button', { class: 'linkish danger', type: 'button', onclick: () => ask(s.revokeAsk(k.name)) && act(() => api('POST', '/console/keys/revoke', { id: k.id })) }, s.revoke)))) : h('p', { class: 'small' }, s.none),
        h('form', { class: 'row', onsubmit: (e) => {
          e.preventDefault();
          act(async () => {
            const r = await api('POST', '/console/keys', { name: F.keyName || undefined, kind: F.keyKind });
            C.secret = { kind: 'key', text: r.secret, note: s.secret };
            F.keyName = '';
          });
        } },
        h('label', { class: 'field grow' }, s.keyName, input('keyName', { maxlength: 60 })),
        h('label', { class: 'field' }, s.keyKind, h('select', { class: 'input', 'data-focus': 'c:keyKind', onchange: (e) => (F.keyKind = e.target.value) }, h('option', { value: 'full', selected: F.keyKind === 'full' }, s.full), h('option', { value: 'read', selected: F.keyKind === 'read' }, s.read))),
        h('button', { class: 'btn', type: 'submit' }, s.create)),
        secretBox('key')) : null,
      manage ? card(s.hooks,
        h('p', { class: 'note' }, s.hooksNote),
        a.webhooks.length ? h('ul', { class: 'rows' }, a.webhooks.map((w) => h('li', {}, h('div', {}, h('span', { class: 'mono' }, w.url), w.previousUntil ? h('span', { class: 'small' }, s.hookOverlap(stamp(w.previousUntil))) : null),
          h('div', { class: 'row' },
            h('button', { class: 'linkish', type: 'button', onclick: () => ask(s.rotateAsk) && act(async () => {
              const r = await api('POST', '/console/webhooks/rotate', { id: w.id });
              C.secret = { kind: 'hook', text: r.secret, note: s.hookRotated + ' ' + s.secret };
            }) }, s.rotate),
            h('button', { class: 'linkish danger', type: 'button', onclick: () => ask(s.removeAsk(w.url)) && act(() => api('POST', '/console/webhooks/remove', { id: w.id })) }, s.remove))))) : h('p', { class: 'small' }, s.none),
        h('form', { class: 'row', onsubmit: (e) => {
          e.preventDefault();
          act(async () => {
            const r = await api('POST', '/console/webhooks', { url: F.hookUrl.trim() });
            C.secret = { kind: 'hook', text: r.secret, note: s.hookSecret + ' ' + s.secret };
            F.hookUrl = '';
          });
        } }, h('label', { class: 'field grow' }, s.url, input('hookUrl', { type: 'url', required: true, placeholder: 'https://' })), h('button', { class: 'btn', type: 'submit' }, s.add)),
        secretBox('hook')) : null);
  }

  function membersView(ctx) {
    ctxNow = ctx;
    const a = acct();
    if (!a) return loadingView(ctx);
    const m = T.members;
    if (a.kind !== 'org') return h('div', { class: 'view' }, head(m.title), card(null, h('p', { class: 'note' }, m.personal), h('div', {}, h('button', { class: 'btn', type: 'button', onclick: () => openView('you') }, T.newOrg))));
    const { manage, own } = can(a);
    const full = a.plan.used >= a.plan.seats;
    const onlyOwner = a.members.filter((x) => x.role === 'owner').length === 1; // the last owner cannot leave
    const roleSelect = (mem) => h('select', { class: 'input slim', 'aria-label': mem.name, 'data-focus': 'c:role:' + mem.userId, onchange: (e) => act(() => api('POST', '/console/members/role', { userId: mem.userId, role: e.target.value })) },
      ['owner', 'admin', 'viewer'].map((r) => h('option', { value: r, selected: r === mem.role }, role(r))));
    return h('div', { class: 'view' },
      head(m.title, h('span', { class: 'note' }, m.seats(a.plan.used, a.plan.seats))),
      errBox(),
      card(null,
        h('ul', { class: 'rows' }, a.members.map((mem) => h('li', {},
          h('div', {}, h('b', {}, mem.name, mem.you ? h('span', { class: 'small' }, ` (${m.you})`) : null), h('span', { class: 'small' }, m.since(day(mem.since)))),
          h('div', { class: 'row tight' },
            own && !mem.you ? roleSelect(mem) : h('span', { class: 'tag' }, role(mem.role)),
            mem.you && mem.role === 'owner' && onlyOwner ? null
              : mem.you
              ? h('button', { class: 'linkish danger', type: 'button', onclick: () => ask(m.leaveAsk) && act(async () => {
                await api('POST', '/console/members/remove', { userId: mem.userId });
                localStorage.removeItem('yr.account');
                location.href = '/' + (LANG === 'ja' ? '?lang=ja' : '');
              }) }, m.leave)
              : (mem.role === 'owner' ? own : manage) ? h('button', { class: 'linkish danger', type: 'button', onclick: () => ask(m.removeAsk(mem.name)) && act(() => api('POST', '/console/members/remove', { userId: mem.userId })) }, m.remove) : null))))),
      manage ? card(m.invite,
        h('p', { class: 'note' }, m.inviteNote),
        h('form', { class: 'row', onsubmit: (e) => {
          e.preventDefault();
          act(async () => {
            const r = await api('POST', '/console/invites', { role: F.inviteRole });
            C.secret = { kind: 'invite', text: r.url, note: m.inviteNote };
          });
        } },
        h('select', { class: 'input slim', 'aria-label': 'role', 'data-focus': 'c:inviteRole', onchange: (e) => (F.inviteRole = e.target.value) }, (own ? ['viewer', 'admin', 'owner'] : ['viewer', 'admin']).map((r) => h('option', { value: r, selected: r === F.inviteRole }, role(r)))),
        h('button', { class: 'btn', type: 'submit', disabled: full }, m.make),
        full && own ? h('button', { class: 'linkish', type: 'button', onclick: () => openView('plan') }, m.morePlan) : null),
        secretBox('invite'),
        a.invites.length ? h('div', { class: 'stack' }, h('h3', {}, m.pending), h('ul', { class: 'rows' }, a.invites.map((i) => h('li', {},
          h('div', {}, h('b', {}, role(i.role)), h('span', { class: 'small' }, `${m.expires(stamp(i.expiresAt))} · ${m.by(i.by)}`)),
          h('button', { class: 'linkish danger', type: 'button', onclick: () => act(() => api('POST', '/console/invites/revoke', { id: i.id })) }, m.revoke))))) : null) : null);
  }

  function planView(ctx) {
    ctxNow = ctx;
    const a = acct();
    if (!a) return loadingView(ctx);
    const P = T.plan;
    if (a.kind !== 'org') return h('div', { class: 'view' }, head(P.title), card(null, h('p', { class: 'note' }, P.personal)));
    const p = a.plan;
    const { own } = can(a);
    if (F.seats == null) F.seats = Math.max(p.seats, p.used);
    const statusText = p.status === 'trial' ? P.status.trial(day(p.until)) : p.status === 'active' ? P.status.active(day(p.until)) : p.status === 'grace' ? P.status.grace(day(p.graceUntil)) : P.status.lapsed;
    const months = p.status === 'active' ? [1, 12, 0] : [1, 12];
    if (!months.includes(F.months)) F.months = 1;
    const getQuote = () => act(async () => {
      C.quote = null;
      C.quote = await api('POST', '/console/billing/quote', { seats: Number(F.seats), months: F.months });
    });
    const pay = () => act(async () => {
      const co = await api('POST', '/console/billing/checkout', { seats: Number(F.seats), months: F.months, lang: LANG });
      C.pay = co;
      // the pay button is one node kept across redraws, so a payment in progress is not lost
      C.payEl = h('div', { class: 'paybox' });
      Yenrail.checkoutButton(C.payEl, {
        endpoint: co.endpoint, invoice: co.invoiceId, wallet: co.walletUrl || undefined, locale: LANG,
        onPaid: () => {
          C.pay = null;
          C.payEl = null;
          C.quote = null;
          C.flash = P.paid;
          refresh();
        },
      });
    });
    return h('div', { class: 'view' },
      head(P.title),
      errBox(),
      card(null,
        h('span', { class: 'label' }, P.price(fmtAmount(p.price, p.currency))),
        h('div', { class: 'big' }, statusText),
        h('p', { class: 'note' }, T.members.seats(p.used, p.seats)),
        C.flash ? h('p', { class: 'ok' }, C.flash) : null,
        h('p', { class: 'small' }, P.rule)),
      own ? card(null,
        h('div', { class: 'row end' },
          h('label', { class: 'field' }, P.seats, h('input', { class: 'input slim', type: 'number', min: Math.max(1, p.used), max: 10000, step: 1, value: F.seats, 'data-focus': 'c:seats', oninput: (e) => {
            F.seats = e.target.value;
            C.quote = null;
          } })),
          h('div', { class: 'field' }, P.months, h('div', { class: 'seg' }, months.map((m) => h('button', { type: 'button', 'aria-pressed': String(F.months === m), onclick: () => {
            F.months = m;
            getQuote();
          } }, m === 1 ? P.m1 : m === 12 ? P.m12 : P.m0)))),
          h('button', { class: 'btn', type: 'button', onclick: getQuote }, P.estimate)),
        C.quote ? h('div', { class: 'stack' },
          h('div', { class: 'big' }, P.quote(fmtAmount(C.quote.amount, C.quote.currency))),
          h('p', { class: 'note' }, P.until(day(C.quote.until)) + (Number(C.quote.credit) > 0 ? ' ' + P.credit(fmtAmount(C.quote.credit, C.quote.currency)) : '')),
          C.pay ? null : h('div', {}, h('button', { class: 'btn primary', type: 'button', onclick: pay }, P.pay)),
          h('p', { class: 'small' }, P.payNote)) : null,
        C.payEl) : h('p', { class: 'note' }, P.ownerOnly),
      own ? card(P.receipts, a.receipts.length ? h('ul', { class: 'rows' }, a.receipts.map((r) => h('li', {},
        h('div', {}, h('b', {}, fmtAmount(r.amount, p.currency)), h('span', { class: 'small' }, `${stamp(r.paidAt)} · ${P.seatsLabel(r.seats)} · ${day(r.until)}`)),
        h('span', { class: 'mono small' }, sh(r.txHash))))) : h('p', { class: 'small' }, P.none)) : null);
  }

  function auditView(ctx) {
    ctxNow = ctx;
    const a = acct();
    if (!a) return loadingView(ctx);
    return h('div', { class: 'view' },
      head(T.audit.title),
      card(null, a.audit.length ? h('ul', { class: 'rows' }, a.audit.map((x) => h('li', {},
        h('div', {}, h('b', {}, (T.act[x.action] || (() => x.action))(x.detail || {})), h('span', { class: 'small' }, `${stamp(x.at)} · ${x.actor ? x.actor.name || T.audit.deleted : T.audit.system}`))))) : h('p', { class: 'small' }, T.audit.none)));
  }

  function youView(ctx) {
    ctxNow = ctx;
    const Y = T.you;
    const me = C.me;
    const a = acct();
    if (!F.orgPayee && a) F.orgPayee = a.payee;
    return h('div', { class: 'view' },
      head(me.user.name, h('button', { class: 'btn', type: 'button', onclick: logout }, T.logout)),
      errBox(),
      card(Y.passkeys,
        h('p', { class: 'note' }, Y.passkeysNote),
        h('ul', { class: 'rows' }, me.user.passkeys.map((k) => h('li', {},
          h('div', {}, h('b', {}, k.name), h('span', { class: 'small' }, `${Y.created(day(k.createdAt))}${k.lastUsedAt ? ' · ' + Y.used(stamp(k.lastUsedAt)) : ''}${k.backedUp ? ' · ' + Y.synced : ''}`)),
          me.user.passkeys.length > 1 ? h('button', { class: 'linkish danger', type: 'button', onclick: () => ask(Y.removeAsk) && act(async () => (C.me = await withReauth(() => api('POST', '/auth/passkeys/remove', { id: k.id })))) }, Y.remove) : null))),
        h('div', {}, h('button', { class: 'btn', type: 'button', onclick: () => act(async () => {
          const s = await withReauth(() => api('POST', '/auth/passkeys/start'));
          C.me = await api('POST', '/auth/passkeys/finish', { flow: s.flow, credential: await makePasskey(s.options), passkeyName: deviceName() });
        }) }, Y.add),
          h('button', { class: 'btn', type: 'button', onclick: () => ask(Y.othersAsk) && act(async () => (C.me = await api('POST', '/auth/logout-others'))) }, Y.others))),
      card(Y.accounts, h('ul', { class: 'rows' }, me.accounts.map((x) => h('li', {},
        h('div', {}, h('b', {}, x.name), h('span', { class: 'small' }, `${T.kind[x.kind]} · ${role(x.role)}`)),
        x.id === C.account ? h('span', { class: 'tag' }, T.current) : h('a', { class: 'linkish', href: accountUrl(x.id) }, T.open))))),
      card(Y.orgTitle,
        h('p', { class: 'note' }, Y.orgNote(fmtAmount(me.price.seat, me.price.currency), me.price.trialDays, me.price.trialSeats)),
        h('form', { class: 'stack', onsubmit: (e) => {
          e.preventDefault();
          act(async () => {
            const r = await api('POST', '/console/accounts', { kind: 'org', name: F.orgName, payee: F.orgPayee.trim() });
            localStorage.setItem('yr.account', r.created);
            location.href = accountUrl(r.created);
          });
        } },
        h('label', { class: 'field' }, Y.orgName, input('orgName', { maxlength: 60, required: true })),
        h('label', { class: 'field' }, Y.orgPayee, input('orgPayee', { class: 'input mono', spellcheck: 'false', required: true, placeholder: '0x…' })),
        h('div', {}, h('button', { class: 'btn primary', type: 'submit' }, Y.orgCreate)))),
      card(Y.deleteTitle,
        h('p', { class: 'note' }, Y.deleteNote),
        h('div', {}, h('button', { class: 'btn danger', type: 'button', onclick: () => ask(Y.deleteAsk) && act(async () => {
          try {
            await withReauth(() => api('POST', '/auth/delete'));
          } catch (e) {
            if (e.code === 'last_owner') throw Object.assign(new Error(Y.deleteBlocked), { code: e.code });
            throw e;
          }
          localStorage.removeItem('yr.account');
          location.href = '/';
        }) }, Y.deleteBtn))));
  }

  function openView(key) {
    if (ctxNow) ctxNow.go(key);
  }

  function switcher() {
    const accounts = (C.me && C.me.accounts) || [];
    return h('label', { class: 'switch' },
      h('select', { 'aria-label': T.brand, 'data-focus': 'c:switch', onchange: (e) => {
        if (e.target.value === '+') return openView('you');
        localStorage.setItem('yr.account', e.target.value);
        location.href = accountUrl(e.target.value);
      } },
      accounts.map((a) => h('option', { value: a.id, selected: a.id === C.account }, `${a.name}（${T.kind[a.kind]}）`)),
      h('option', { value: '+' }, '+ ' + T.newOrg)));
  }

  function banner(ctx) {
    ctxNow = ctx;
    const a = acct();
    if (!a) return null;
    const B = T.banner;
    const out = [];
    const p = a.plan;
    const toPlan = can(a).own ? h('button', { class: 'linkish', type: 'button', onclick: () => openView('plan') }, B.toPlan) : null;
    const left = p.until ? Math.max(0, Math.ceil((p.until - (a.now || Date.now())) / 86400000)) : 0; // the server's clock
    if (p.status === 'trial' && left <= 7) out.push(h('div', { class: 'banner info' }, B.trial(left, day(p.until)), ' ', toPlan));
    if (p.status === 'grace') out.push(h('div', { class: 'banner' }, B.grace(day(p.graceUntil)), ' ', toPlan));
    if (p.status === 'lapsed') out.push(h('div', { class: 'banner' }, B.lapsed, ' ', toPlan));
    if (a.payeeChange) out.push(h('div', { class: 'banner' }, B.payee(stamp(a.payeeChange.at), a.payeeChange.by)));
    return out.length ? h('div', { class: 'banners' }, out) : null;
  }

  // ───────── Start ─────────
  let start;
  const ready = new Promise((ok) => (start = ok));
  window.YenrailDashboard = {
    session: true,
    ready,
    headers: () => ({ 'x-yenrail-console': '1', 'x-yenrail-account': C.account }),
    fetch: () => ({ account: () => api('GET', '/console/account').then((v) => (C.view = v)) }),
    side: () => switcher(),
    banner,
    views: [], // chosen for the account in afterSignIn
    strings: {
      ja: {
        readOnly: '閲覧のみの役割', logout: 'ログアウト', readOnlyNote: '閲覧のみの役割では作れません。',
        api: {
          keyNote: '鍵は「設定」のページで作ります。例の $KEY に入れて使います。説明は docs/API.md にあります。',
          hooksOff: '「設定」のページで送り先を足すと、支払いのたびに署名つきの知らせが届きます。',
        },
      },
      en: {
        readOnly: 'Viewer role', logout: 'Sign out', readOnlyNote: 'Viewers cannot make links.',
        api: {
          keyNote: 'Make keys on the Settings page and put one in $KEY. The reference is docs/API.md.',
          hooksOff: 'Add endpoints on the Settings page to get a signed notice for every payment.',
        },
      },
    },
    logout,
    onSignedOut: () => location.reload(),
    onLapsed: () => location.reload(),
  };

  // the pages an account shows: members and the plan for an organization, the audit log for those who manage it
  const PAGES = { settings: settingsView, members: membersView, plan: planView, audit: auditView, you: youView };
  function viewsFor(acc) {
    const manage = acc.role === 'owner' || acc.role === 'admin';
    const keys = ['settings'].concat(acc.kind === 'org' ? ['members', 'plan'] : [], manage ? ['audit'] : [], ['you']);
    return keys.map((key) => ({ key, label: { ja: STR.ja.nav[key], en: STR.en.nav[key] }, render: PAGES[key] }));
  }

  async function afterSignIn(prefer) {
    C.error = null;
    const startView = new URLSearchParams(location.search).get('view'); // read before the address is tidied
    const invite = sessionStorage.getItem('yr.invite');
    if (invite) return invitePage(invite);
    const accounts = C.me.accounts;
    if (!accounts.length) return startPage();
    const want = prefer || new URLSearchParams(location.search).get('account') || localStorage.getItem('yr.account');
    const acc = accounts.find((a) => a.id === want) || accounts[0];
    if (acc.lapsed) return lapsedPage(acc);
    C.account = acc.id;
    localStorage.setItem('yr.account', acc.id);
    if (new URLSearchParams(location.search).get('account') !== acc.id) history.replaceState(null, '', accountUrl(acc.id));
    try {
      C.view = await api('GET', '/console/account');
    } catch (e) {
      if (e.lapsed) return lapsedPage(acc);
      throw e;
    }
    window.YenrailDashboard.views = viewsFor(acc);
    if (startView) window.YenrailDashboard.view = startView;
    start();
  }

  (async () => {
    const m = location.hash.match(/^#invite=([A-Za-z0-9_-]+)$/);
    if (m) {
      sessionStorage.setItem('yr.invite', m[1]);
      history.replaceState(null, '', location.pathname + location.search);
    }
    try {
      C.me = await api('GET', '/auth/me');
    } catch (e) {
      return signInPage();
    }
    afterSignIn();
  })();
})();
