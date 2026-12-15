/*!
  * Yenrail: SDK for the ServiceEscrow contract. Unaudited prototype.
  * One file, no dependencies. Browser: <script src="yenrail.js">. Node: require.
 *
  *   const pay = Yenrail({ contract, token, chainId, relay });      // relay delivers signed messages (omit it and users send their own)
  *   const offer = await pay.signOffer({ payer, terms });              // payee: agree to the terms (one signature)
  *   const { dealId } = await pay.checkout(offer);                     // payer: pay (one signature, no approval)
  *   await pay.deliver(dealId, fileHash);  await pay.release(dealId);  // declare delivery, confirm and pay
  *   pay.mount('#deal', { dealId });                                   // state and action buttons
  *   await pay.verify({ dealId, orderId, payee, amount });             // server-side check
  *   await pay.trace(dealId);  await pay.reconcile();                  // history, books
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.Yenrail = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  // ───────── keccak256 (digests are computed locally; an RPC answer is never trusted for them) ─────────
  const M64 = (1n << 64n) - 1n;
  const RC = [
    0x1n, 0x8082n, 0x800000000000808an, 0x8000000080008000n, 0x808bn, 0x80000001n, 0x8000000080008081n, 0x8000000000008009n,
    0x8an, 0x88n, 0x80008009n, 0x8000000an, 0x8000808bn, 0x800000000000008bn, 0x8000000000008089n, 0x8000000000008003n,
    0x8000000000008002n, 0x8000000000000080n, 0x800an, 0x800000008000000an, 0x8000000080008081n, 0x8000000000008080n, 0x80000001n, 0x8000000080008008n,
  ];
  const ROT = [0, 1, 62, 28, 27, 36, 44, 6, 55, 20, 3, 10, 43, 25, 39, 41, 45, 15, 21, 8, 18, 2, 61, 56, 14];
  const rotl = (v, n) => (n === 0 ? v : ((v << BigInt(n)) | (v >> BigInt(64 - n))) & M64);
  function keccakF(s) {
    const C = new Array(5);
    const B = new Array(25);
    for (let round = 0; round < 24; round++) {
      for (let x = 0; x < 5; x++) C[x] = s[x] ^ s[x + 5] ^ s[x + 10] ^ s[x + 15] ^ s[x + 20];
      for (let x = 0; x < 5; x++) {
        const D = C[(x + 4) % 5] ^ rotl(C[(x + 1) % 5], 1);
        for (let y = 0; y < 25; y += 5) s[x + y] ^= D;
      }
      for (let x = 0; x < 5; x++) for (let y = 0; y < 5; y++) B[y + 5 * ((2 * x + 3 * y) % 5)] = rotl(s[x + 5 * y], ROT[x + 5 * y]);
      for (let y = 0; y < 25; y += 5) for (let x = 0; x < 5; x++) s[x + y] = B[x + y] ^ (~B[((x + 1) % 5) + y] & M64 & B[((x + 2) % 5) + y]);
      s[0] ^= RC[round];
    }
  }
  function keccak256(bytes) {
    const rate = 136;
    const padded = new Uint8Array(Math.ceil((bytes.length + 1) / rate) * rate);
    padded.set(bytes);
    padded[bytes.length] ^= 0x01;
    padded[padded.length - 1] ^= 0x80;
    const s = new Array(25).fill(0n);
    for (let off = 0; off < padded.length; off += rate) {
      for (let i = 0; i < rate / 8; i++) {
        let lane = 0n;
        for (let b = 7; b >= 0; b--) lane = (lane << 8n) | BigInt(padded[off + i * 8 + b]);
        s[i] ^= lane;
      }
      keccakF(s);
    }
    const out = new Uint8Array(32);
    for (let i = 0; i < 4; i++) for (let b = 0; b < 8; b++) out[i * 8 + b] = Number((s[i] >> BigInt(8 * b)) & 0xffn);
    return out;
  }

  // ───────── Encoding ─────────
  const strip = (h) => (h.startsWith('0x') ? h.slice(2) : h);
  const toHex = (bytes) => Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
  const fromHex = (hex) => {
    const s = strip(hex);
    const out = new Uint8Array(s.length / 2);
    for (let i = 0; i < out.length; i++) out[i] = parseInt(s.slice(i * 2, i * 2 + 2), 16);
    return out;
  };
  const utf8 = (str) => new TextEncoder().encode(str);
  const khex = (hex) => toHex(keccak256(fromHex(hex))); // hex -> hex (no 0x)
  const kstr = (str) => toHex(keccak256(utf8(str)));
  const sel = (signature) => '0x' + kstr(signature).slice(0, 8);


  // Error messages. English is the source; Yenrail.locale = 'ja' switches to Japanese. Codes never change with language.
  const JA = {
      " (pass token, tokenName, tokenVersion, decimals and payMethod yourself)": "（token・tokenName・tokenVersion・decimals・payMethod を自分で渡してください）",
      "payMethod must be 'eip3009' or 'allowance'": "payMethod は eip3009 か allowance です",
      "No proposal to accept (the amount changed, or the proposal is your own)": "受けられる提案がありません（額が変わったか、自分の提案です）",
      "Refused by the token (balance, signature validity, freeze, or pause)": "通貨の側で通りませんでした（残高・署名の期限・凍結・停止）",
      "contract and token addresses are required": "contract と token のアドレスが要ります",
      "A dispute can be raised once, after all rejections are used": "異議は、差し戻しを使い切った後に 1 回だけ出せます",
      "This payment method needs a signature from an externally owned account": "この払い方は、普通の財布（EOA）の署名が要ります",
      "The transaction succeeded but no Opened event was found": "取引は通りましたが、開いた記録が見つかりません",
      "Switch the wallet to the right network": "ウォレットのネットワークを切り替えてください",
      "Malformed 32-byte value": "32 バイトの値の形が正しくありません",
      "Timed out waiting for the transaction": "取引の確認が時間内に終わりませんでした",
      "Malformed address: ": "アドレスの形が正しくありません: ",
      "The signature is stale or already used": "署名が古いか、もう使われています",
      "The relayer did not return a transaction": "届ける係が取引を返しませんでした",
      "Not a party to this deal": "この取引の当事者ではありません",
      "Not possible in the deal's current state": "いまの状態ではできない操作です",
      "No rejections left": "差し戻しの回数を使い切りました",
      "Sign with the payee's wallet": "受注者の財布で署名してください",
      "Sign with the payer's wallet": "依頼者の財布で署名してください",
      "Target element not found": "置き場所の要素が見つかりません",
      "Malformed amount: ": "額の形が正しくありません: ",
      "Nothing to push": "送り出せる手数料がありません",
      "This offer has already been used": "この同意はもう使われています",
      "Rejected in the wallet": "ウォレットで取り消されました",
      "Only the payer can do this": "依頼者だけができる操作です",
      "Only the payee can do this": "受注者だけができる操作です",
      "Too early": "まだその時期ではありません",
      "Malformed signature": "署名の形が正しくありません",
      "No wallet found": "ウォレットが見つかりません",
      "This needs the escrow contract address (config contract)": "これにはエスクローのコントラクトのアドレス（設定の contract）が要ります",
      "Too many decimal places: ": "小数の桁が多すぎます: ",
      "The signature has expired": "署名の期限が切れています",
      "Token transfer failed": "通貨の送金に失敗しました",
      "Invalid terms": "条件が正しくありません",
      "This wallet is the shop's own. Pay from another wallet": "このウォレットはお店のものです。別のウォレットから払ってください",
      "This signature was already used: the payment went through, or it was cancelled. Check the shop's screen or the wallet's history before paying again": "この署名はもう使われています（支払いが済んだか、取り消されています）。もう一度払う前に、お店の画面かウォレットの履歴を見てください",
      "Invalid signature": "署名が正しくありません",
      "The transaction would revert": "取引が通りませんでした",
      "No account available": "アカウントがありません",
      "Could not read the deal": "取引を読めませんでした",
      "This token is not supported": "この通貨は使えません",
      "Unknown token: ": "知らない通貨です: ",
      "The deadline has passed": "期限を過ぎています",
      "RPC request failed": "通信に失敗しました",
      "The transaction failed": "取引が失敗しました",
      "Insufficient balance (": "残高が足りません（",
      "Number out of range": "数が範囲の外です",
      "Insufficient balance": "残高が足りません"
  };
  const tr = (text) => (Yenrail.locale === 'ja' && JA[text]) || text;

  // UI labels. English is the source; Japanese with Yenrail.locale = 'ja' (or config locale: 'ja'). Override single labels with config labels.
  const LABELS = {
    en: {
      unit: '',
      status: { none: 'Deal not found', offered: 'Paid in, waiting for the payee to accept', funded: 'In progress', delivered: 'Delivered, waiting for review', closed: 'Closed' },
      role: { payer: 'Payer', payee: 'Payee', other: 'Viewer' },
      act: {
        accept: 'Accept the terms', cancel: 'Withdraw the payment', deliver: 'Mark as delivered', release: 'Confirm and pay',
        reject: 'Reject', dispute: 'Dispute (adds 14 days)', reclaim: 'Take the full amount back', refund: 'Refund in full', extend: 'Extend the deadline by 7 days',
        releaseAfterReview: 'Collect (review period over)', releaseAfterReviewOther: 'Settle (review period over)',
        proposeSplit: 'Propose a split', acceptSplit: 'Accept the proposal',
      },
      pay: 'Pay', paying: { sign: 'Confirm in your wallet…', open: 'Paying…', approve: 'Approve in your wallet…', permit: 'Approve in your wallet…', done: 'Paid' },
      amount: 'Amount', fee: 'of which fee', deliverBy: 'Delivery deadline', reviewEnds: 'Review ends', rejectsLeft: 'Rejections left',
      connect: 'Connect wallet', proposal: 'Proposal: to the payee', splitInput: 'Amount for the payee', working: 'Working…', disputed: 'Disputed',
    },
    ja: {
      unit: '円',
      status: { none: '取引が見つかりません', offered: '入金済み・受注者の同意待ち', funded: '制作中', delivered: '納品済み・確認待ち', closed: '完了' },
      role: { payer: '依頼者', payee: '受注者', other: '閲覧' },
      act: {
        accept: '条件に同意して受ける', cancel: '入金を引き上げる', deliver: '納品を宣言', release: '納品確認（支払う）',
        reject: '差し戻す', dispute: '異議（14 日待つ）', reclaim: '全額を取り戻す', refund: '全額を返す', extend: '期限を 7 日延ばす',
        releaseAfterReview: '期間の経過で受け取る', releaseAfterReviewOther: '期間の経過で支払いを確定',
        proposeSplit: '分け方を提案', acceptSplit: '提案を受ける',
      },
      pay: '払う', paying: { sign: '財布で承認…', open: '支払い中…', approve: '財布で利用を許可…', permit: '財布で利用を許可…', done: '支払いました' },
      amount: '代金', fee: 'うち手数料', deliverBy: '納品の期限', reviewEnds: '確認の期限', rejectsLeft: '残りの差し戻し',
      connect: '財布をつなぐ', proposal: '提案: 受注者へ', splitInput: '受注者へ渡す額', working: '処理中…', disputed: '異議あり',
    },
  };

  class EscrowError extends Error {
    constructor(code, message, cause) {
      super(tr(message));
      this.name = 'EscrowError';
      this.code = code;
      if (cause) this.cause = cause;
    }
  }

  const word = (v) => {
    const n = BigInt(v);
    if (n < 0n || n >= 1n << 256n) throw new EscrowError('bad_params', 'Number out of range');
    return n.toString(16).padStart(64, '0');
  };
  const isAddr = (a) => typeof a === 'string' && /^0x[0-9a-fA-F]{40}$/.test(a);
  const addrWord = (a) => {
    if (!isAddr(a)) throw new EscrowError('bad_address', tr('Malformed address: ') + a);
    return strip(a).toLowerCase().padStart(64, '0');
  };
  const b32 = (h) => {
    if (typeof h !== 'string' || !/^0x[0-9a-fA-F]{64}$/.test(h)) throw new EscrowError('bad_params', 'Malformed 32-byte value');
    return strip(h).toLowerCase();
  };
  const split = (hex) => {
    const s = strip(hex || '');
    const out = [];
    for (let i = 0; i + 64 <= s.length; i += 64) out.push(s.slice(i, i + 64));
    return out;
  };
  const toAddr = (w) => '0x' + w.slice(24);
  const toBig = (w) => BigInt('0x' + w);
  const sameAddr = (a, b) => !!a && !!b && a.toLowerCase() === b.toLowerCase();
  const ZERO = '0x' + '0'.repeat(40);
  const ZERO32 = '0x' + '0'.repeat(64);
  const DAY = 86400;
  const DISPUTE_EXTENSION = 14 * DAY;

  function parseUnits(value, decimals) {
    const s = String(value).trim();
    if (!/^\d+(\.\d+)?$/.test(s)) throw new EscrowError('bad_amount', tr('Malformed amount: ') + value);
    const [int, frac = ''] = s.split('.');
    if (frac.length > decimals) throw new EscrowError('bad_amount', tr('Too many decimal places: ') + value);
    return BigInt(int + frac.padEnd(decimals, '0'));
  }
  function formatUnits(raw, decimals) {
    const s = BigInt(raw).toString().padStart(decimals + 1, '0');
    const int = s.slice(0, s.length - decimals);
    const frac = s.slice(s.length - decimals).replace(/0+$/, '');
    return frac ? int + '.' + frac : int;
  }

  /** Order id -> the 32-byte reference stored in the contract (keccak256). A 0x + 64 hex value passes through. */
  function refOf(orderId) {
    if (typeof orderId === 'string' && /^0x[0-9a-fA-F]{64}$/.test(orderId)) return orderId.toLowerCase();
    return '0x' + kstr(String(orderId));
  }
  /** Delivered bytes -> delivery hash */
  const hashBytes = (bytes) => '0x' + toHex(keccak256(bytes));

  // The contract's shape. test/sdk.cjs checks it against the compiled ABI.
  const TERMS_T = 'Terms(address payee,uint256 amount,address feeRecipient,uint256 fee,uint32 deliverWithin,uint32 reviewPeriod,uint32 revisionPeriod,uint8 rejects,bytes32 ref)';
  const TERMS_TUPLE = '(address,uint256,address,uint256,uint32,uint32,uint32,uint8,bytes32)';
  const SIG_TUPLE = '(uint8,bytes32,bytes32)';
  const SEL = {
    open: sel('open(' + TERMS_TUPLE + ')'),
    openWithSignatures: sel('openWithSignatures(address,' + TERMS_TUPLE + ',uint256,bytes,uint256,uint256,' + SIG_TUPLE + ')'),
    openWithAllowance: sel('openWithAllowance(address,' + TERMS_TUPLE + ',uint256,bytes,uint256,bytes)'),
    voidPayment: sel('voidPayment(bytes32)'), paymentVoided: sel('paymentVoided(address,bytes32)'),
    permit: sel('permit(address,address,uint256,uint256,uint8,bytes32,bytes32)'), permitNonces: sel('nonces(address)'),
    actBySig: sel('actBySig(uint256,uint8,uint256,address,uint256,uint256,bytes)'),
    accept: sel('accept(uint256)'), cancel: sel('cancel(uint256)'), markDelivered: sel('markDelivered(uint256,bytes32)'),
    release: sel('release(uint256)'), reject: sel('reject(uint256)'), reclaim: sel('reclaim(uint256)'), refund: sel('refund(uint256)'),
    proposeSplit: sel('proposeSplit(uint256,uint256)'), acceptSplit: sel('acceptSplit(uint256,uint256)'),
    extendDeadline: sel('extendDeadline(uint256,uint64)'), dispute: sel('dispute(uint256)'),
    releaseAfterReview: sel('releaseAfterReview(uint256)'), pushFees: sel('pushFees(address)'), pushPayout: sel('pushPayout(address)'), payoutsOwed: sel('payoutsOwed(address)'),
    getDeal: sel('getDeal(uint256)'), dealCount: sel('dealCount()'), feesOwed: sel('feesOwed(address)'), nonces: sel('nonces(uint256,address)'),
    maxAmount: sel('maxAmount()'), token: sel('token()'),
    approve: sel('approve(address,uint256)'), allowance: sel('allowance(address,address)'), balanceOf: sel('balanceOf(address)'), decimals: sel('decimals()'),
    cancelAuthorization: sel('cancelAuthorization(address,bytes32,uint8,bytes32,bytes32)'),
    transferWithAuthorization: sel('transferWithAuthorization(address,address,uint256,uint256,uint256,bytes32,uint8,bytes32,bytes32)'),
    // PaySplitter.pay(Payment, Auth): both structs are static, so their fields are encoded in place
    splitPay: sel('pay((address,address,address,uint256,bytes32,address,uint256),(uint256,uint256,uint8,bytes32,bytes32))'),
  };
  const TRANSFER_TOPIC = '0x' + kstr('Transfer(address,address,uint256)');
  // PaySplitter.Paid(bytes32 indexed ref, address indexed payer, address indexed payee, address token, uint256 amount, address feeRecipient, uint256 feePaid)
  const PAID_TOPIC = '0x' + kstr('Paid(bytes32,address,address,address,uint256,address,uint256)');
  const TOPIC = {
    Opened: '0x' + kstr('Opened(uint256,bytes32,address,address,uint256,address,uint256,bool)'),
    Schedule: '0x' + kstr('Schedule(uint256,uint64,uint64,uint8)'),
    Acted: '0x' + kstr('Acted(uint256,uint8,address,uint256)'),
    Closed: '0x' + kstr('Closed(uint256,uint256,uint256,uint256,bytes32,address)'),
    FeesPushed: '0x' + kstr('FeesPushed(address,uint256,address)'),
    PayoutDeferred: '0x' + kstr('PayoutDeferred(uint256,address,uint256)'),
    PayoutPushed: '0x' + kstr('PayoutPushed(address,uint256,address)'),
  };
  const ERR = {
    BadParams: ['bad_params', 'Invalid terms'],
    NotPayer: ['not_payer', 'Only the payer can do this'],
    NotPayee: ['not_payee', 'Only the payee can do this'],
    NotParty: ['not_party', 'Not a party to this deal'],
    WrongStatus: ['wrong_status', 'Not possible in the deal\'s current state'],
    TooEarly: ['too_early', 'Too early'],
    TooLate: ['too_late', 'The deadline has passed'],
    NoRejectsLeft: ['no_rejects_left', 'No rejections left'],
    NoMatchingProposal: ['no_matching_proposal', 'No proposal to accept (the amount changed, or the proposal is your own)'],
    UnsupportedToken: ['unsupported_token', 'This token is not supported'],
    NothingToPush: ['nothing_to_push', 'Nothing to push'],
    Expired: ['expired', 'The signature has expired'],
    BadSignature: ['bad_signature', 'Invalid signature'],
    BadNonce: ['bad_nonce', 'The signature is stale or already used'],
    AlreadyUsed: ['already_used', 'This offer has already been used'],
    DisputeUnavailable: ['dispute_unavailable', 'A dispute can be raised once, after all rejections are used'],
    SafeERC20FailedOperation: ['token_transfer_failed', 'Token transfer failed'],
  };
  const ERRORS = {};
  for (const [name, v] of Object.entries(ERR)) ERRORS[sel(name + (name === 'SafeERC20FailedOperation' ? '(address)' : '()'))] = v;
  // The token's own "insufficient balance" (OpenZeppelin 5 custom error; the real JPYC reverts with a string, which maps to token_rejected)
  ERRORS[sel('ERC20InsufficientBalance(address,uint256,uint256)')] = ['insufficient_balance', 'Insufficient balance'];

  const STATUS = ['none', 'offered', 'funded', 'delivered', 'closed'];
  const ACT = ['accept', 'cancel', 'deliver', 'release', 'reject', 'reclaim', 'refund', 'proposeSplit', 'acceptSplit', 'extend', 'dispute'];
  const ACT_ID = Object.fromEntries(ACT.map((n, i) => [n, i]));
  const DIRECT = { accept: 'accept', cancel: 'cancel', deliver: 'markDelivered', release: 'release', reject: 'reject', reclaim: 'reclaim', refund: 'refund', proposeSplit: 'proposeSplit', acceptSplit: 'acceptSplit', extend: 'extendDeadline', dispute: 'dispute' };

  /** A read-only provider from a JSON-RPC URL (servers, or display without a wallet) */
  function httpProvider(rpcUrl) {
    let n = 0;
    return {
      async request({ method, params }) {
        const res = await fetch(rpcUrl, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: ++n, method, params: params || [] }) });
        const json = await res.json();
        if (json.error) {
          const e = new Error(json.error.message || 'RPC error');
          e.code = json.error.code;
          e.data = json.error.data;
          throw e;
        }
        return json.result;
      },
    };
  }

  // Providers shape failures differently; dig out the revert data the contract returned.
  function revertData(e, depth) {
    if (!e || (depth || 0) > 4) return null;
    if (typeof e === 'string') return /^0x[0-9a-fA-F]{8,}$/.test(e) ? e : null;
    if (typeof e !== 'object') return null;
    for (const k of ['data', 'error', 'cause', 'info', 'originalError']) {
      const hit = revertData(e[k], (depth || 0) + 1);
      if (hit) return hit;
    }
    return null;
  }
  function toEscrowError(e) {
    if (e instanceof EscrowError) return e;
    if (e && (e.code === 4001 || e.code === 'ACTION_REJECTED')) return new EscrowError('user_rejected', 'Rejected in the wallet', e);
    const data = revertData(e);
    const known = data && ERRORS[data.slice(0, 10).toLowerCase()];
    if (known) return new EscrowError(known[0], known[1], e);
    if (data && data.slice(0, 10) === '0x08c379a0') return new EscrowError('token_rejected', 'Refused by the token (balance, signature validity, freeze, or pause)', e);
    if (data) return new EscrowError('reverted', 'The transaction would revert', e);
    // When the relayer refuses, pass its reason code through (no_order, terms_mismatch, sanctioned, user_cap, ...).
    if (e && e.name === 'RelayError' && typeof e.code === 'string') return new EscrowError(e.code, e.message, e);
    return new EscrowError('rpc_error', (e && e.message) || 'RPC request failed', e);
  }
  const splitSig = (sig) => {
    const s = strip(sig);
    if (s.length !== 130) throw new EscrowError('bad_signature', 'Malformed signature');
    let v = parseInt(s.slice(128, 130), 16);
    if (v < 27) v += 27;
    return { v, r: '0x' + s.slice(0, 64), s: '0x' + s.slice(64, 128) };
  };
  // Token-side signatures (EIP-3009, permit) are v, r, s. A smart-contract wallet signature (not 65 bytes) cannot be used there.
  const sigWords = (sig) => {
    if (typeof sig === 'string') throw new EscrowError('bad_signature', 'This payment method needs a signature from an externally owned account');
    return word(sig.v) + b32(sig.r) + b32(sig.s);
  };
  // The escrow's own signatures (offer, payment, action) are bytes: r + s + v for an EOA, or the raw bytes of an ERC-1271 wallet.
  const sigHex = (sig) => (typeof sig === 'string' ? strip(sig) : strip(sig.r) + strip(sig.s) + Number(sig.v).toString(16).padStart(2, '0'));
  const bytesTail = (hex) => word(hex.length / 2) + hex.padEnd(Math.ceil(hex.length / 64) * 64, '0');

  function Yenrail(cfg) {
    // The escrow contract is optional: without it only direct payments (payDirect, checkoutButton) are available.
    if (!cfg || !isAddr(cfg.token) || (cfg.contract != null && !isAddr(cfg.contract))) throw new EscrowError('bad_config', 'contract and token addresses are required');
    const contract = cfg.contract || null;
    const needTarget = (to) => {
      if (!to) throw new EscrowError('bad_config', 'This needs the escrow contract address (config contract)');
    };
    const token = cfg.token;
    const pollMs = cfg.pollMs || 1000;
    const tokenDomain = { name: cfg.tokenName || 'JPY Coin', version: cfg.tokenVersion || '1' };
    // How to pay: 'eip3009' = signed transfer (JPYC, USDC, ...) / 'allowance' = approval + payment signature (any ERC-20)
    const payMethod = cfg.payMethod || 'eip3009';
    if (payMethod !== 'eip3009' && payMethod !== 'allowance') throw new EscrowError('bad_config', 'payMethod must be \'eip3009\' or \'allowance\'');
    const walletProvider = () => {
      const p = cfg.provider || (typeof window !== 'undefined' ? window.ethereum : null);
      if (!p) throw new EscrowError('no_wallet', 'No wallet found');
      return p;
    };
    const reader = cfg.rpcUrl ? httpProvider(cfg.rpcUrl) : null;
    const readProvider = () => reader || walletProvider();
    // A wallet that can show what a payment is for (the passkey wallet) gets the details; it checks them against the signed nonce.
    const describeTo = (h) => {
      const p = cfg.provider;
      if (p && typeof p.describe === 'function') p.describe(h);
    };

    let account = cfg.account || null;
    let decimalsCache = cfg.decimals != null ? cfg.decimals : null;
    let chainIdCache = cfg.chainId != null ? BigInt(cfg.chainId) : null;

    const call = async (to, data, from) => needTarget(to) || readProvider().request({ method: 'eth_call', params: [from ? { from, to, data } : { to, data }, 'latest'] });
    async function decimals() {
      if (decimalsCache == null) decimalsCache = Number(toBig(split(await call(token, SEL.decimals))[0]));
      return decimalsCache;
    }
    async function chainId() {
      if (chainIdCache == null) chainIdCache = BigInt(await readProvider().request({ method: 'eth_chainId', params: [] }));
      return chainIdCache;
    }
    async function now() {
      const block = await readProvider().request({ method: 'eth_getBlockByNumber', params: ['latest', false] });
      return Number(BigInt(block.timestamp));
    }

    /** Connect the wallet. Uses config.account if it was given. */
    async function connect() {
      const p = walletProvider();
      try {
        if (!account) {
          const list = await p.request({ method: 'eth_requestAccounts', params: [] });
          if (!list || !list.length) throw new EscrowError('no_account', 'No account available');
          account = list[0];
        }
        if (cfg.chainId != null && !cfg.account) {
          const want = '0x' + Number(cfg.chainId).toString(16);
          const have = await p.request({ method: 'eth_chainId', params: [] });
          if (BigInt(have) !== BigInt(want)) {
            try {
              await p.request({ method: 'wallet_switchEthereumChain', params: [{ chainId: want }] });
            } catch (e) {
              throw new EscrowError('wrong_chain', 'Switch the wallet to the right network', e);
            }
          }
        }
        return account;
      } catch (e) {
        throw toEscrowError(e);
      }
    }

    async function waitReceipt(p, hash) {
      const started = Date.now();
      for (;;) {
        const receipt = await p.request({ method: 'eth_getTransactionReceipt', params: [hash] });
        if (receipt) {
          if (BigInt(receipt.status) !== 1n) throw new EscrowError('tx_failed', 'The transaction failed', receipt);
          return receipt;
        }
        if (Date.now() - started > (cfg.timeoutMs || 180000)) throw new EscrowError('timeout', 'Timed out waiting for the transaction');
        await new Promise((r) => setTimeout(r, pollMs));
      }
    }

    // Send. Through the relayer if there is one, otherwise from the user's wallet. Either way the call is simulated first, so a failure is reported before anything is sent.
    async function exec(to, data, opts) {
      needTarget(to);
      try {
        if (cfg.relay && !(opts && opts.direct)) {
          await call(to, data, cfg.relayFrom);
          const out = await cfg.relay({ to, data });
          const hash = typeof out === 'string' ? out : out && out.txHash;
          if (!hash) throw new EscrowError('relay_failed', 'The relayer did not return a transaction');
          return await waitReceipt(readProvider(), hash);
        }
        const from = await connect();
        const p = walletProvider();
        await p.request({ method: 'eth_call', params: [{ from, to, data }, 'latest'] });
        const hash = await p.request({ method: 'eth_sendTransaction', params: [{ from, to, data }] });
        return await waitReceipt(p, hash);
      } catch (e) {
        throw toEscrowError(e);
      }
    }

    // ───────── Signatures (EIP-712) ─────────
    const DOMAIN_T = 'EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)';
    const domainSep = (name, version, chain, verifying) => khex(kstr(DOMAIN_T) + kstr(name) + kstr(version) + word(chain) + addrWord(verifying));
    const typed = (sepHex, structHex) => '0x' + khex('1901' + sepHex + structHex);
    const termsWords = (t) => addrWord(t.payee) + word(t.amount) + addrWord(t.feeRecipient) + word(t.fee) + word(t.deliverWithin) + word(t.reviewPeriod) + word(t.revisionPeriod) + word(t.rejects) + b32(t.ref);

    /** The offer digest (what the payee signs, and the nonce of the payer's EIP-3009 authorization). Computed locally. */
    async function offerDigest(payer, t, offerDeadline) {
      const termsHash = khex(kstr(TERMS_T) + termsWords(t));
      const struct = khex(kstr('Offer(address payer,Terms terms,uint256 offerDeadline)' + TERMS_T) + addrWord(payer) + termsHash + word(offerDeadline));
      return typed(domainSep('ServiceEscrow', '1', await chainId(), contract), struct);
    }

    async function signTyped(domain, primaryType, types, message) {
      const from = await connect();
      const data = {
        types: Object.assign({ EIP712Domain: [{ name: 'name', type: 'string' }, { name: 'version', type: 'string' }, { name: 'chainId', type: 'uint256' }, { name: 'verifyingContract', type: 'address' }] }, types),
        primaryType,
        domain: Object.assign({}, domain, { chainId: Number(await chainId()) }),
        message,
      };
      try {
        const raw = await walletProvider().request({ method: 'eth_signTypedData_v4', params: [from, JSON.stringify(data)] });
        return strip(raw).length === 130 ? splitSig(raw) : raw; // not 65 bytes: keep it as a smart-contract wallet signature
      } catch (e) {
        throw toEscrowError(e);
      }
    }
    const TERMS_FIELDS = [
      { name: 'payee', type: 'address' }, { name: 'amount', type: 'uint256' }, { name: 'feeRecipient', type: 'address' }, { name: 'fee', type: 'uint256' },
      { name: 'deliverWithin', type: 'uint32' }, { name: 'reviewPeriod', type: 'uint32' }, { name: 'revisionPeriod', type: 'uint32' }, { name: 'rejects', type: 'uint8' }, { name: 'ref', type: 'bytes32' },
    ];
    const termsMessage = (t) => ({ payee: t.payee, amount: t.amount.toString(), feeRecipient: t.feeRecipient, fee: t.fee.toString(), deliverWithin: t.deliverWithin, reviewPeriod: t.reviewPeriod, revisionPeriod: t.revisionPeriod, rejects: t.rejects, ref: t.ref });

    /**
          * UI terms -> contract terms.
          * input: { orderId, payee, amount, fee?, feeRecipient?, deliverInDays?, reviewDays?, revisionDays?, rejects? } (amounts as decimal strings)
     */
    async function terms(input) {
      if (input && typeof input.amount === 'bigint' && input.ref) return input; // already in contract form
      const dec = await decimals();
      const t = {
        payee: input.payee,
        amount: parseUnits(input.amount, dec),
        feeRecipient: input.feeRecipient || ZERO,
        fee: parseUnits(input.fee == null ? '0' : input.fee, dec),
        deliverWithin: Math.round((input.deliverInDays == null ? 14 : input.deliverInDays) * DAY),
        reviewPeriod: Math.round((input.reviewDays == null ? 14 : input.reviewDays) * DAY),
        revisionPeriod: Math.round((input.revisionDays == null ? 7 : input.revisionDays) * DAY),
        rejects: input.rejects == null ? 2 : Number(input.rejects),
        ref: refOf(input.orderId == null ? '' : input.orderId),
      };
      addrWord(t.payee);
      // the contract refuses these too (MIN_REVISION_PERIOD): said here, before anyone signs
      if (t.rejects > 0 && t.revisionPeriod < DAY) throw new Error('revisionDays must be at least 1 when rejects is above 0: without time to redo the work, a rejection after the delivery date would let the payer reclaim at once');
      return t;
    }

    /** Payee: agree to the terms (one signature, no gas). Pass the result to the payer's checkout. */
    async function signOffer(input) {
      const t = await terms(input.terms);
      const payee = await connect();
      if (!sameAddr(payee, t.payee)) throw new EscrowError('not_payee', 'Sign with the payee\'s wallet');
      const offerDeadline = input.offerDeadline != null ? Number(input.offerDeadline) : (await now()) + Math.round((input.validDays == null ? 14 : input.validDays) * DAY);
      const offerSig = await signTyped({ name: 'ServiceEscrow', version: '1', verifyingContract: contract }, 'Offer',
        { Offer: [{ name: 'payer', type: 'address' }, { name: 'terms', type: 'Terms' }, { name: 'offerDeadline', type: 'uint256' }], Terms: TERMS_FIELDS },
        { payer: input.payer, terms: termsMessage(t), offerDeadline });
      return { payer: input.payer, terms: t, offerDeadline, offerSig, digest: await offerDigest(input.payer, t, offerDeadline) };
    }

    /** Payer: sign the payment without sending it. For a reserved payment, store the result and call submitPayment when the balance arrives. */
    async function signPayment(offer, opts) {
      const payer = await connect();
      if (!sameAddr(payer, offer.payer)) throw new EscrowError('not_payer', 'Sign with the payer\'s wallet');
      const digest = await offerDigest(offer.payer, offer.terms, offer.offerDeadline); // rebuilt from the terms; the digest the other side reports is never trusted
      if (payMethod === 'allowance') {
        const payDeadline = (await now()) + Math.round(((opts && opts.validDays) == null ? 3 : opts.validDays) * DAY);
        const paySig = await signTyped({ name: 'ServiceEscrow', version: '1', verifyingContract: contract }, 'Payment',
          { Payment: [{ name: 'offer', type: 'bytes32' }, { name: 'deadline', type: 'uint256' }] }, { offer: digest, deadline: payDeadline });
        return Object.assign({}, offer, { digest, method: 'allowance', payDeadline, paySig });
      }
      const validAfter = 0;
      const validBefore = (await now()) + Math.round(((opts && opts.validDays) == null ? 3 : opts.validDays) * DAY);
      const authSig = await signTyped({ name: tokenDomain.name, version: tokenDomain.version, verifyingContract: token }, 'ReceiveWithAuthorization',
        { ReceiveWithAuthorization: [{ name: 'from', type: 'address' }, { name: 'to', type: 'address' }, { name: 'value', type: 'uint256' }, { name: 'validAfter', type: 'uint256' }, { name: 'validBefore', type: 'uint256' }, { name: 'nonce', type: 'bytes32' }] },
        { from: payer, to: contract, value: offer.terms.amount.toString(), validAfter, validBefore, nonce: digest });
      return Object.assign({}, offer, { digest, validAfter, validBefore, authSig });
    }

    // bytes are dynamic: the head holds an offset and the content goes after the head (ABI encoding)
    const openData = (p) => {
      const offer = bytesTail(sigHex(p.offerSig));
      if (p.method === 'allowance') {
        const head = 14 * 32; // payer 1 + terms 9 + deadline 1 + offset 1 + deadline 1 + offset 1
        return SEL.openWithAllowance + addrWord(p.payer) + termsWords(p.terms) + word(p.offerDeadline) + word(head) + word(p.payDeadline) + word(head + offer.length / 2) + offer + bytesTail(sigHex(p.paySig));
      }
      const head = 17 * 32; // payer 1 + terms 9 + deadline 1 + offset 1 + validAfter/validBefore 2 + token signature 3
      return SEL.openWithSignatures + addrWord(p.payer) + termsWords(p.terms) + word(p.offerDeadline) + word(head) + word(p.validAfter) + word(p.validBefore) + sigWords(p.authSig) + offer;
    };

    function openedId(receipt) {
      const log = (receipt.logs || []).find((l) => sameAddr(l.address, contract) && l.topics[0] === TOPIC.Opened);
      if (!log) throw new EscrowError('tx_failed', 'The transaction succeeded but no Opened event was found', receipt);
      return toBig(strip(log.topics[1])).toString();
    }

    /** Submit a signed payment and open the deal. Anyone may call it; the content cannot be changed. */
    async function submitPayment(payment) {
      const receipt = await exec(contract, openData(payment));
      return { dealId: openedId(receipt), txHash: receipt.transactionHash, ref: payment.terms.ref };
    }

    /** Payer: pay (one signature, no approval). `offer` is what the payee's signOffer returned. */
    async function checkout(offer, opts) {
      const onStep = (opts && opts.onStep) || (() => {});
      const dec = await decimals();
      const payer = await connect();
      const balance = toBig(split(await call(token, SEL.balanceOf + addrWord(payer)))[0]);
      if (balance < offer.terms.amount && !(opts && opts.reserve)) throw new EscrowError('insufficient_balance', tr('Insufficient balance (') + formatUnits(balance, dec) + ')');
      if (payMethod === 'allowance') await ensureAllowance(payer, offer.terms.amount, opts, onStep);
      onStep('sign');
      const payment = await signPayment(offer, opts);
      if (balance < offer.terms.amount) return { reserved: true, payment };
      onStep('open');
      const result = await submitPayment(payment);
      onStep('done');
      return result;
    }

    /** Make sure the allowance is enough. With permit (config.permit) this is a signature the relayer delivers; without it the user sends one approve transaction, once. */
    async function ensureAllowance(payer, amount, opts, onStep) {
      const allowance = toBig(split(await call(token, SEL.allowance + addrWord(payer) + addrWord(contract)))[0]);
      if (allowance >= amount) return;
      const max = (1n << 256n) - 1n;
      const value = opts && opts.approveExact ? amount : max; // a standing allowance can only be drawn with a payment signed by the payer
      if (cfg.permit) {
        onStep('permit');
        const nonce = toBig(split(await call(token, SEL.permitNonces + addrWord(payer)))[0]);
        const deadline = (await now()) + DAY;
        const sig = await signTyped({ name: tokenDomain.name, version: tokenDomain.version, verifyingContract: token }, 'Permit',
          { Permit: [{ name: 'owner', type: 'address' }, { name: 'spender', type: 'address' }, { name: 'value', type: 'uint256' }, { name: 'nonce', type: 'uint256' }, { name: 'deadline', type: 'uint256' }] },
          { owner: payer, spender: contract, value: value.toString(), nonce: nonce.toString(), deadline });
        await exec(token, SEL.permit + addrWord(payer) + addrWord(contract) + word(value) + word(deadline) + sigWords(sig));
        return;
      }
      onStep('approve');
      await exec(token, SEL.approve + addrWord(contract) + word(value), { direct: true });
    }

    /** Payer: cancel a reserved payment (invalidates the signature). */
    async function cancelPayment(payment) {
      if (payment.method === 'allowance') return (await exec(contract, SEL.voidPayment + b32(payment.digest), { direct: true })).transactionHash; // sent by the payer directly; nobody else can void it
      const sig = await signTyped({ name: tokenDomain.name, version: tokenDomain.version, verifyingContract: token }, 'CancelAuthorization',
        { CancelAuthorization: [{ name: 'authorizer', type: 'address' }, { name: 'nonce', type: 'bytes32' }] }, { authorizer: payment.payer, nonce: payment.digest });
      return (await exec(token, SEL.cancelAuthorization + addrWord(payment.payer) + b32(payment.digest) + sigWords(sig))).transactionHash;
    }

    /** Open by sending transactions directly (approve + open, own gas). Starts as offered. */
    async function open(input, opts) {
      const onStep = (opts && opts.onStep) || (() => {});
      const t = await terms(input);
      const from = await connect();
      const allowance = toBig(split(await call(token, SEL.allowance + addrWord(from) + addrWord(contract)))[0]);
      if (allowance < t.amount) {
        onStep('approve');
        await exec(token, SEL.approve + addrWord(contract) + word(t.amount), { direct: true });
      }
      onStep('open');
      const receipt = await exec(contract, SEL.open + termsWords(t), { direct: true });
      onStep('done');
      return { dealId: openedId(receipt), txHash: receipt.transactionHash, ref: t.ref };
    }

    // ───────── Party actions ─────────
    async function act(name, id, arg) {
      const a = BigInt(arg == null ? 0 : arg);
      if (!cfg.relay) {
        const data = SEL[DIRECT[name]] + word(id) + (name === 'deliver' || name === 'proposeSplit' || name === 'acceptSplit' || name === 'extend' ? word(a) : '');
        return (await exec(contract, data)).transactionHash;
      }
      const signer = await connect();
      const nonce = toBig(split(await call(contract, SEL.nonces + word(id) + addrWord(signer)))[0]);
      const deadline = (await now()) + (cfg.actionValidSec || 3600);
      const sig = await signTyped({ name: 'ServiceEscrow', version: '1', verifyingContract: contract }, 'Action',
        { Action: [{ name: 'id', type: 'uint256' }, { name: 'act', type: 'uint8' }, { name: 'arg', type: 'uint256' }, { name: 'actor', type: 'address' }, { name: 'nonce', type: 'uint256' }, { name: 'deadline', type: 'uint256' }] },
        { id: String(id), act: ACT_ID[name], arg: a.toString(), actor: signer, nonce: nonce.toString(), deadline });
      const data = SEL.actBySig + word(id) + word(ACT_ID[name]) + word(a) + addrWord(signer) + word(nonce) + word(deadline) + word(7 * 32) + bytesTail(sigHex(sig));
      return (await exec(contract, data)).transactionHash;
    }
    const amountArg = (name) => async (id, payeeAmount) => act(name, id, parseUnits(payeeAmount, await decimals()));

    async function getDeal(id) {
      const w = split(await call(contract, SEL.getDeal + word(id)));
      if (w.length < 16) throw new EscrowError('rpc_error', 'Could not read the deal');
      const dec = await decimals();
      const status = STATUS[Number(toBig(w[10]))];
      const deliveredAt = Number(toBig(w[6]));
      const reviewPeriod = Number(toBig(w[7]));
      const disputed = toBig(w[11]) === 1n;
      return {
        id: String(id),
        payer: toAddr(w[0]), payee: toAddr(w[1]), feeRecipient: toAddr(w[2]),
        amount: formatUnits(toBig(w[3]), dec), fee: formatUnits(toBig(w[4]), dec), amountRaw: toBig(w[3]), feeRaw: toBig(w[4]),
        deliverBy: Number(toBig(w[5])), deliveredAt, reviewPeriod, revisionPeriod: Number(toBig(w[8])),
        rejectsLeft: Number(toBig(w[9])), status, disputed,
        reviewEndsAt: deliveredAt ? deliveredAt + reviewPeriod + (disputed ? DISPUTE_EXTENSION : 0) : null,
        splitProposer: toAddr(w[12]), splitPayeeAmount: formatUnits(toBig(w[13]), dec),
        ref: '0x' + w[14], deliveryHash: '0x' + w[15],
        exists: status !== 'none',
      };
    }

    /** Current state and the actions this account may take. */
    async function state(id, who) {
      const [deal, t] = await Promise.all([getDeal(id), now()]);
      const me = who || account;
      const role = sameAddr(me, deal.payer) ? 'payer' : sameAddr(me, deal.payee) ? 'payee' : 'other';
      const actions = [];
      const inReview = deal.status === 'delivered' && t < deal.reviewEndsAt;
      if (deal.status === 'offered') {
        if (role === 'payer') actions.push('cancel');
        if (role === 'payee') {
          if (t <= deal.deliverBy) actions.push('accept');
          actions.push('refund');
        }
      } else if (deal.status === 'funded') {
        if (role === 'payer') {
          actions.push('release', 'extend');
          if (t > deal.deliverBy) actions.push('reclaim');
        }
        if (role === 'payee') {
          if (t <= deal.deliverBy) actions.push('deliver');
          actions.push('refund');
        }
      } else if (deal.status === 'delivered') {
        if (role === 'payer') {
          actions.push('release');
          if (inReview && deal.rejectsLeft > 0) actions.push('reject');
          if (inReview && deal.rejectsLeft === 0 && !deal.disputed) actions.push('dispute');
        }
        if (role === 'payee') actions.push('refund');
        if (t >= deal.reviewEndsAt) actions.push('releaseAfterReview');
      }
      const open_ = deal.status === 'funded' || deal.status === 'delivered';
      const hasProposal = open_ && deal.splitProposer !== ZERO;
      if (open_ && role !== 'other') {
        actions.push('proposeSplit');
        if (hasProposal && !sameAddr(deal.splitProposer, me)) actions.push('acceptSplit');
      }
      return { deal, now: t, role, actions, reviewEndsAt: deal.reviewEndsAt, hasProposal };
    }

    /** Payouts the token refused and the contract recorded (frozen recipient or paused token). */
    async function payoutsOwed(recipient) {
      const w = split(await call(contract, SEL.payoutsOwed + addrWord(recipient || (await connect()))));
      return formatUnits(toBig(w[0]), await decimals());
    }
    async function feesOwed(recipient) {
      const w = split(await call(contract, SEL.feesOwed + addrWord(recipient || (await connect()))));
      return formatUnits(toBig(w[0]), await decimals());
    }

    // ───────── Direct payment (no escrow) ─────────
    // The payer signs EIP-3009 transfers straight to the payee, and the fee to the platform. No contract of ours is
    // involved: nothing is held, nothing can be stuck. Use it when goods and money change hands at the same moment
    // (for example: the buyer checks a preview, pays, and the full file unlocks), or for a deposit.
    const TRANSFER_TYPES = { TransferWithAuthorization: [{ name: 'from', type: 'address' }, { name: 'to', type: 'address' }, { name: 'value', type: 'uint256' }, { name: 'validAfter', type: 'uint256' }, { name: 'validBefore', type: 'uint256' }, { name: 'nonce', type: 'bytes32' }] };
    const directNonce = (ref, i) => '0x' + khex(strip(ref) + word(i));

    /** Payer: sign the transfers without sending them. input: { orderId, payee, amount, fee?, feeRecipient?, validMinutes? } (amount includes the fee) */
    async function signDirect(input) {
      if (payMethod !== 'eip3009') throw new EscrowError('bad_config', 'Direct payment needs a token with EIP-3009');
      const dec = await decimals();
      const payer = await connect();
      const total = parseUnits(input.amount, dec);
      const fee = parseUnits(input.fee == null ? '0' : input.fee, dec);
      if (total <= 0n || fee > total || (fee > 0n && !isAddr(input.feeRecipient || ''))) throw new EscrowError('bad_params', 'Invalid terms');
      addrWord(input.payee);
      if (sameAddr(input.payee, payer)) throw new EscrowError('bad_params', "This wallet is the shop's own. Pay from another wallet");
      const ref = refOf(input.orderId == null ? '' : input.orderId);
      const validBefore = (await now()) + Math.round((input.validMinutes == null ? 30 : input.validMinutes) * 60);
      const parts = [[input.payee, total - fee]];
      if (fee > 0n) parts.push([input.feeRecipient, fee]);
      describeTo({ kind: 'direct', memo: input.memo, ahead: !!input.ahead });
      const transfers = [];
      for (let i = 0; i < parts.length; i++) {
        const [to, value] = parts[i];
        const nonce = directNonce(ref, i);
        const sig = await signTyped({ name: tokenDomain.name, version: tokenDomain.version, verifyingContract: token }, 'TransferWithAuthorization', TRANSFER_TYPES,
          { from: payer, to, value: value.toString(), validAfter: 0, validBefore, nonce });
        transfers.push({ to, value, nonce, sig });
      }
      return { payer, ref, validBefore, transfers };
    }

    /** Anyone: submit signed direct transfers. The payee's transfer goes first, the fee second. */
    async function submitDirect(d) {
      const txHashes = [];
      for (const t of d.transfers) {
        const data = SEL.transferWithAuthorization + addrWord(d.payer) + addrWord(t.to) + word(t.value) + word(0) + word(d.validBefore) + b32(t.nonce) + sigWords(t.sig);
        txHashes.push((await exec(token, data)).transactionHash);
      }
      return { txHashes, ref: d.ref };
    }

    /** Payer: pay directly. One signature for the payee and one for the fee; no approval, no gas when a relayer is set. */
    async function payDirect(input, opts) {
      const onStep = (opts && opts.onStep) || (() => {});
      const dec = await decimals();
      const payer = await connect();
      const balance = toBig(split(await call(token, SEL.balanceOf + addrWord(payer)))[0]);
      if (balance < parseUnits(input.amount, dec)) throw new EscrowError('insufficient_balance', tr('Insufficient balance (') + formatUnits(balance, dec) + ')');
      onStep('sign');
      const d = await signDirect(input);
      onStep('send');
      const out = await submitDirect(d);
      onStep('done');
      return out;
    }

    // ───────── Split payment (one signature pays the payee and a fee, through the PaySplitter contract) ─────────
    // The payer signs one EIP-3009 authorization to the splitter. The nonce is derived from the payee, the order
    // reference, the fee recipient and the fee, so nobody who submits the signature can change any of them.
    const RECEIVE_TYPES = { ReceiveWithAuthorization: TRANSFER_TYPES.TransferWithAuthorization };
    const splitNonce = (payee, ref, feeRecipient, feeRaw) => '0x' + khex(addrWord(payee) + b32(ref) + addrWord(feeRecipient) + word(feeRaw));

    /** Payer: sign without sending. input: { splitter, orderId, payee, amount, fee?, feeRecipient?, validMinutes? } (amount includes the fee) */
    async function signSplit(input) {
      if (payMethod !== 'eip3009') throw new EscrowError('bad_config', 'Direct payment needs a token with EIP-3009');
      addrWord(input.splitter);
      addrWord(input.payee);
      const dec = await decimals();
      const payer = await connect();
      const total = parseUnits(input.amount, dec);
      const fee = parseUnits(input.fee == null ? '0' : input.fee, dec);
      if (total <= 0n || fee >= total || (fee > 0n && !isAddr(input.feeRecipient || ''))) throw new EscrowError('bad_params', 'Invalid terms');
      if (sameAddr(input.payee, payer)) throw new EscrowError('bad_params', "This wallet is the shop's own. Pay from another wallet");
      const feeRecipient = fee > 0n ? input.feeRecipient : ZERO;
      const ref = refOf(input.orderId == null ? '' : input.orderId);
      const validBefore = (await now()) + Math.round((input.validMinutes == null ? 30 : input.validMinutes) * 60);
      const nonce = splitNonce(input.payee, ref, feeRecipient, fee);
      describeTo({ kind: 'split', payee: input.payee, ref, fee: fee.toString(), feeRecipient, memo: input.memo, ahead: !!input.ahead });
      const sig = await signTyped({ name: tokenDomain.name, version: tokenDomain.version, verifyingContract: token }, 'ReceiveWithAuthorization', RECEIVE_TYPES,
        { from: payer, to: input.splitter, value: total.toString(), validAfter: 0, validBefore, nonce });
      return { splitter: input.splitter, payer, payee: input.payee, ref, total, fee, feeRecipient, validBefore, nonce, sig };
    }

    /** Anyone: submit a signed split payment (from the payer's wallet, or through the relayer if one is set). */
    async function submitSplit(d) {
      const data = SEL.splitPay + addrWord(token) + addrWord(d.payer) + addrWord(d.payee) + word(d.total) + b32(d.ref) + addrWord(d.feeRecipient) + word(d.fee)
        + word(0) + word(d.validBefore) + sigWords(d.sig);
      return { txHash: (await exec(d.splitter, data)).transactionHash, ref: d.ref };
    }

    /**
     * Server-side check of a direct payment. Reads the receipts and looks for the token's own Transfer events:
     * payer -> payee for (amount - fee) and payer -> feeRecipient for fee. Never trust a hash the browser reports
     * without this. expect: { txHashes, payer, payee, amount, fee?, feeRecipient?, confirmations? }
     */
    async function verifyDirect(expect) {
      const dec = await decimals();
      const total = parseUnits(expect.amount, dec);
      const fee = parseUnits(expect.fee == null ? '0' : expect.fee, dec);
      const want = [[expect.payee, total - fee]];
      if (fee > 0n) want.push([expect.feeRecipient, fee]);
      const head = BigInt(await readProvider().request({ method: 'eth_blockNumber', params: [] }));
      const logs = [];
      const problems = [];
      const seenTx = new Set();
      for (const h of expect.txHashes || []) {
        if (seenTx.has(String(h).toLowerCase())) continue; // the same transaction is never counted twice
        seenTx.add(String(h).toLowerCase());
        const r = await readProvider().request({ method: 'eth_getTransactionReceipt', params: [h] });
        if (!r || BigInt(r.status) !== 1n) { problems.push('tx:' + h); continue; }
        if (expect.confirmations && head - BigInt(r.blockNumber) < BigInt(expect.confirmations)) { problems.push('confirmations:' + h); continue; }
        for (const l of r.logs || []) if (sameAddr(l.address, token) && l.topics[0] === TRANSFER_TOPIC && l.topics.length === 3) logs.push(l);
      }
      const used = new Set();
      for (const [to, value] of want) {
        const i = logs.findIndex((l, k) => !used.has(k) && sameAddr(toAddr(strip(l.topics[1])), expect.payer) && sameAddr(toAddr(strip(l.topics[2])), to) && toBig(strip(l.data)) === value);
        if (i < 0) problems.push('missing:' + to);
        else used.add(i);
      }
      return { ok: problems.length === 0, problems };
    }

    /**
     * Server-side check of a split payment (PaySplitter). Reads the receipt and looks for the splitter's own Paid event:
     * only the splitter can emit it, and only after the tokens moved. A marketplace names the payee and the fee per
     * payment, so every term is compared, the fee included: the payer's signature fixes the fee, but the event only
     * records what was paid, so a payer who signed a smaller fee would otherwise pass. A fee the token refused to move
     * (a frozen fee recipient) shows as feePaid 0; pass allowRefusedFee to accept that case.
     * expect: { txHash, splitter, orderId | ref, payee, amount, fee?, feeRecipient?, payer?, confirmations?, allowRefusedFee? }
     * Returns { ok, problems, payer, feePaid, blockNumber }.
     */
    async function verifySplit(expect) {
      const problems = [];
      const hash = String(expect.txHash || '');
      if (!/^0x[0-9a-fA-F]{64}$/.test(hash)) return { ok: false, problems: ['bad_tx'] };
      if (!isAddr(expect.splitter || '') || !isAddr(expect.payee || '')) throw new EscrowError('bad_params', 'splitter and payee addresses are required');
      const dec = await decimals();
      const total = parseUnits(expect.amount, dec);
      const fee = parseUnits(expect.fee == null ? '0' : expect.fee, dec);
      const ref = expect.ref != null ? String(expect.ref).toLowerCase() : refOf(expect.orderId == null ? '' : expect.orderId);
      const r = await readProvider().request({ method: 'eth_getTransactionReceipt', params: [hash] });
      if (!r) return { ok: false, problems: ['not_found'] };
      if (BigInt(r.status) !== 1n) return { ok: false, problems: ['failed'] };
      if (expect.confirmations) {
        const head = BigInt(await readProvider().request({ method: 'eth_blockNumber', params: [] }));
        if (head - BigInt(r.blockNumber) + 1n < BigInt(expect.confirmations)) return { ok: false, problems: ['confirmations'], pending: true };
      }
      const ev = (r.logs || []).find((l) => sameAddr(l.address, expect.splitter) && l.topics && l.topics[0] === PAID_TOPIC && l.topics.length === 4 && String(l.topics[1]).toLowerCase() === ref);
      if (!ev) return { ok: false, problems: ['no_paid_event'] };
      const d = split(ev.data);
      const payer = toAddr(strip(ev.topics[2]));
      const feePaid = toBig(d[3]);
      if (!sameAddr(toAddr(strip(ev.topics[3])), expect.payee)) problems.push('payee');
      if (!sameAddr(toAddr(d[0]), token)) problems.push('token');
      if (toBig(d[1]) !== total) problems.push('amount');
      if (expect.payer != null && !sameAddr(payer, expect.payer)) problems.push('payer');
      if (fee > 0n) {
        if (!sameAddr(toAddr(d[2]), expect.feeRecipient || '')) problems.push('fee_recipient');
        if (feePaid !== fee && !(expect.allowRefusedFee && feePaid === 0n)) problems.push('fee');
      } else if (feePaid !== 0n) problems.push('fee');
      return { ok: problems.length === 0, problems, payer, feePaid: formatUnits(feePaid, dec), blockNumber: Number(BigInt(r.blockNumber)) };
    }

    /**
          * Server-side check. Do not trust a dealId reported by a browser: read the chain and compare.
     * expect: { dealId, orderId?, payee?, payer?, amount?, fee?, feeRecipient?, statuses? }
     */
    async function verify(expect) {
      const deal = await getDeal(expect.dealId);
      const problems = [];
      const dec = await decimals();
      const eq = (have, want) => have === parseUnits(want, dec);
      if (!deal.exists) problems.push('not_found');
      else {
        if (expect.orderId != null && deal.ref !== refOf(expect.orderId)) problems.push('order_id');
        if (expect.payee != null && !sameAddr(deal.payee, expect.payee)) problems.push('payee');
        if (expect.payer != null && !sameAddr(deal.payer, expect.payer)) problems.push('payer');
        if (expect.amount != null && !eq(deal.amountRaw, expect.amount)) problems.push('amount');
        if (expect.fee != null && !eq(deal.feeRaw, expect.fee)) problems.push('fee');
        if (expect.feeRecipient != null && !sameAddr(deal.feeRecipient, expect.feeRecipient)) problems.push('fee_recipient');
        if (!(expect.statuses || ['offered', 'funded', 'delivered']).includes(deal.status)) problems.push('status');
      }
      return { ok: problems.length === 0, problems, deal };
    }

    // ───────── History ─────────
    const hexN = (v) => (typeof v === 'number' || typeof v === 'bigint' ? '0x' + BigInt(v).toString(16) : v);
    const ascii = (w) => {
      let out = '';
      for (let i = 0; i < 64; i += 2) {
        const c = parseInt(w.slice(i, i + 2), 16);
        if (c) out += String.fromCharCode(c);
      }
      return out;
    };
    async function decodeLogs(logs) {
      const dec = await decimals();
      const names = Object.fromEntries(Object.entries(TOPIC).map(([k, v]) => [v, k]));
      return logs.map((l) => {
        const type = names[l.topics[0]];
        const d = split(l.data);
        const out = { type, blockNumber: Number(BigInt(l.blockNumber)), logIndex: Number(BigInt(l.logIndex)), txHash: l.transactionHash };
        if (type !== 'FeesPushed' && type !== 'PayoutPushed') out.dealId = toBig(strip(l.topics[1])).toString();
        if (type === 'Opened') Object.assign(out, { ref: l.topics[2], payer: toAddr(strip(l.topics[3])), payee: toAddr(d[0]), amount: formatUnits(toBig(d[1]), dec), feeRecipient: toAddr(d[2]), fee: formatUnits(toBig(d[3]), dec), bySignatures: toBig(d[4]) === 1n });
        else if (type === 'Schedule') Object.assign(out, { deliverBy: Number(toBig(d[0])), reviewEndsAt: Number(toBig(d[1])) || null, rejectsLeft: Number(toBig(d[2])) });
        else if (type === 'Acted') {
          const act = ACT[Number(toBig(strip(l.topics[2])))];
          Object.assign(out, { act, actor: toAddr(strip(l.topics[3])) });
          if (act === 'deliver') out.deliveryHash = '0x' + d[0];
          else if (act === 'proposeSplit' || act === 'acceptSplit') out.payeeAmount = formatUnits(toBig(d[0]), dec);
          else if (act === 'extend') out.deliverBy = Number(toBig(d[0]));
        } else if (type === 'Closed') Object.assign(out, { toPayee: formatUnits(toBig(d[0]), dec), toPayer: formatUnits(toBig(d[1]), dec), fee: formatUnits(toBig(d[2]), dec), reason: ascii(d[3]), caller: toAddr(d[4]) });
        else if (type === 'PayoutDeferred') Object.assign(out, { recipient: toAddr(strip(l.topics[2])), amount: formatUnits(toBig(d[0]), dec) });
        else if (type === 'PayoutPushed') Object.assign(out, { recipient: toAddr(strip(l.topics[1])), amount: formatUnits(toBig(d[0]), dec), caller: toAddr(d[1]) });
        else if (type === 'FeesPushed') Object.assign(out, { recipient: toAddr(strip(l.topics[1])), amount: formatUnits(toBig(d[0]), dec), caller: toAddr(d[1]) });
        return out;
      });
    }
    // Free public nodes refuse a log range over a limit (100 blocks on some, 2026-12): the whole range is asked first, and
    // after a refusal it is read in pieces that halve until the node answers. The size that worked is kept for next time.
    let logChunk = 0; // 0: the whole range has not been refused yet
    async function getLogs(range, topics) {
      const p = readProvider();
      const one = (a, b) => p.request({ method: 'eth_getLogs', params: [{ address: contract, fromBlock: hexN(a), toBlock: hexN(b), topics }] });
      const num = (v) => (typeof v === 'string' && /^0x/i.test(v) ? Number(BigInt(v)) : Number(v));
      const from = num((range && range.fromBlock) || cfg.fromBlock || 0);
      const toIn = (range && range.toBlock) || 'latest';
      if (!logChunk) {
        try {
          return await one(from, toIn);
        } catch (e) {
          logChunk = Math.max(1, Number(cfg.logChunk) || 5000);
        }
      }
      const to = toIn === 'latest' ? Number(BigInt(await p.request({ method: 'eth_blockNumber', params: [] }))) : num(toIn);
      const out = [];
      for (let a = from; a <= to; ) {
        const b = Math.min(to, a + logChunk - 1);
        let got;
        try {
          got = await one(a, b);
        } catch (e) {
          if (logChunk === 1) throw e;
          logChunk = Math.max(1, Math.floor(logChunk / 2));
          continue;
        }
        out.push(...got);
        a = b + 1;
      }
      return out;
    }

    /** The contract's events, oldest first (poll this from a server). An event is identified by txHash + logIndex. */
    async function events(range) {
      return decodeLogs(await getLogs(range, [Object.values(TOPIC)]));
    }

    /** One deal from start to finish: when, who acted, who relayed, what they did, where the money went. */
    async function trace(id, range) {
      const list = await decodeLogs(await getLogs(range, [[TOPIC.Opened, TOPIC.Schedule, TOPIC.Acted, TOPIC.Closed], '0x' + word(id)]));
      const p = readProvider();
      const blocks = {};
      const txs = {};
      for (const e of list) {
        if (!blocks[e.blockNumber]) blocks[e.blockNumber] = await p.request({ method: 'eth_getBlockByNumber', params: [hexN(e.blockNumber), false] });
        if (!txs[e.txHash]) txs[e.txHash] = await p.request({ method: 'eth_getTransactionByHash', params: [e.txHash] });
        e.at = Number(BigInt(blocks[e.blockNumber].timestamp));
        e.sender = txs[e.txHash].from; // who sent the transaction (the relayer, or the party)
        const who = e.actor || e.payer || e.caller;
        if (who) e.relayed = !sameAddr(who, e.sender);
      }
      return list;
    }

    /** Books: is the contract's balance equal to open deals + fees owed + deferred payouts? Recomputed from events. */
    async function reconcile(range) {
      const dec = await decimals();
      const list = await events(range);
      let open_ = 0n;
      let fees = 0n;
      let deferred = 0n; // payouts the token refused, recorded in the contract
      const openIds = new Set();
      for (const e of list) {
        if (e.type === 'Opened') {
          open_ += parseUnits(e.amount, dec);
          openIds.add(e.dealId);
        } else if (e.type === 'Closed') {
          open_ -= parseUnits(e.toPayee, dec) + parseUnits(e.toPayer, dec) + parseUnits(e.fee, dec);
          fees += parseUnits(e.fee, dec);
          openIds.delete(e.dealId);
        } else if (e.type === 'FeesPushed') fees -= parseUnits(e.amount, dec);
        else if (e.type === 'PayoutDeferred') deferred += parseUnits(e.amount, dec);
        else if (e.type === 'PayoutPushed') deferred -= parseUnits(e.amount, dec);
      }
      const balance = toBig(split(await call(token, SEL.balanceOf + addrWord(contract)))[0]);
      const want = open_ + fees + deferred;
      return { ok: balance === want, balance: formatUnits(balance, dec), openTotal: formatUnits(open_, dec), feesOwed: formatUnits(fees, dec), payoutsOwed: formatUnits(deferred, dec), diff: formatUnits(balance >= want ? balance - want : want - balance, dec), openDeals: [...openIds] };
    }

    /**
     * Accounting journal: every movement of money, one row each, oldest first. For bookkeeping and audits.
     *   kind: deposit (payer -> contract), payout (contract -> payee), refund (contract -> payer),
     *         fee_accrued (credited to the fee recipient inside the contract), fee_paid (contract -> fee recipient),
     *         payout_pushed (a deferred payout reaches its owner)
     *   settled: true when the tokens actually moved in that transaction. A payout or refund the token refused
     *            (frozen recipient, paused token) has settled = false and a later payout_pushed row.
     * opts: { account } keeps only rows where that address sends or receives, and adds direction 'in' | 'out'.
     * Direct payments (payDirect) do not pass through the contract; record them from verifyDirect.
     */
    async function journal(range, opts) {
      opts = opts || {};
      const list = await events(range);
      const p = readProvider();
      const blocks = {};
      const parties = {};
      const deferredIn = {}; // txHash -> list of { recipient, amount } refused in that transaction
      for (const e of list) if (e.type === 'PayoutDeferred') (deferredIn[e.txHash] = deferredIn[e.txHash] || []).push(e);
      const rows = [];
      const add = (e, kind, from, to, amount, settled, extra) => rows.push(Object.assign({
        at: null, date: null, blockNumber: e.blockNumber, txHash: e.txHash, logIndex: e.logIndex,
        dealId: e.dealId || null, ref: null, kind, from, to, amount, settled, reason: null, token,
      }, extra || {}));
      const party = async (id) => {
        if (!parties[id]) {
          const d = await getDeal(id);
          parties[id] = { payer: d.payer, payee: d.payee, feeRecipient: d.feeRecipient, ref: d.ref };
        }
        return parties[id];
      };
      const takeDeferred = (txHash, recipient, amount) => {
        const l = deferredIn[txHash] || [];
        const i = l.findIndex((x) => sameAddr(x.recipient, recipient) && x.amount === amount);
        if (i < 0) return false;
        l.splice(i, 1);
        return true;
      };
      for (const e of list) {
        if (e.type === 'Opened') {
          parties[e.dealId] = { payer: e.payer, payee: e.payee, feeRecipient: e.feeRecipient, ref: e.ref };
          add(e, 'deposit', e.payer, contract, e.amount, true, { ref: e.ref });
        } else if (e.type === 'Closed') {
          const d = await party(e.dealId);
          const x = { ref: d.ref, reason: e.reason };
          if (e.toPayee !== '0') add(e, 'payout', contract, d.payee, e.toPayee, !takeDeferred(e.txHash, d.payee, e.toPayee), x);
          if (e.toPayer !== '0') add(e, 'refund', contract, d.payer, e.toPayer, !takeDeferred(e.txHash, d.payer, e.toPayer), x);
          if (e.fee !== '0') add(e, 'fee_accrued', contract, d.feeRecipient, e.fee, false, x);
        } else if (e.type === 'FeesPushed') add(e, 'fee_paid', contract, e.recipient, e.amount, true);
        else if (e.type === 'PayoutPushed') add(e, 'payout_pushed', contract, e.recipient, e.amount, true);
      }
      for (const r of rows) {
        if (!blocks[r.blockNumber]) blocks[r.blockNumber] = await p.request({ method: 'eth_getBlockByNumber', params: [hexN(r.blockNumber), false] });
        r.at = Number(BigInt(blocks[r.blockNumber].timestamp));
        r.date = new Date(r.at * 1000).toISOString();
      }
      if (!opts.account) return rows;
      const out = [];
      for (const r of rows) {
        // fee_accrued stays inside the contract: it is the fee recipient's receivable, not a transfer
        if (sameAddr(r.to, opts.account)) out.push(Object.assign({ direction: 'in' }, r));
        else if (sameAddr(r.from, opts.account)) out.push(Object.assign({ direction: 'out' }, r));
      }
      return out;
    }

    const api = {
      contract, token,
      connect, terms, signOffer, signPayment, submitPayment, checkout, cancelPayment, open,
      signDirect, submitDirect, payDirect, verifyDirect, signSplit, submitSplit, verifySplit,
      /** Token balance of an address (default: the connected wallet), as a decimal string. */
      balance: async (who) => formatUnits(toBig(split(await call(token, SEL.balanceOf + addrWord(who || (await connect()))))[0]), await decimals()),
      getDeal, state, verify, events, trace, reconcile, journal, feesOwed, payoutsOwed, now, offerDigest,
      accept: (id) => act('accept', id),
      cancel: (id) => act('cancel', id),
      deliver: (id, deliveryHash) => act('deliver', id, BigInt(deliveryHash || ZERO32)),
      release: (id) => act('release', id),
      reject: (id) => act('reject', id),
      reclaim: (id) => act('reclaim', id),
      refund: (id) => act('refund', id),
      dispute: (id) => act('dispute', id),
      extend: (id, newDeliverBy) => act('extend', id, newDeliverBy),
      proposeSplit: amountArg('proposeSplit'),
      acceptSplit: amountArg('acceptSplit'),
      releaseAfterReview: async (id) => (await exec(contract, SEL.releaseAfterReview + word(id))).transactionHash,
      pushPayout: async (recipient) => (await exec(contract, SEL.pushPayout + addrWord(recipient || (await connect())))).transactionHash,
      pushFees: async (recipient) => (await exec(contract, SEL.pushFees + addrWord(recipient || (await connect())))).transactionHash,
      get account() { return account; },
    };

    // ───────── UI parts (browser only) ─────────
    const L = Object.assign({}, LABELS[(cfg.locale || Yenrail.locale) === 'ja' ? 'ja' : 'en'], cfg.labels || {});

    const el = (tag, style, text) => {
      const n = document.createElement(tag);
      if (style) n.style.cssText = style;
      if (text != null) n.textContent = text;
      return n;
    };
    const CSS = {
      box: 'font:14px/1.6 system-ui,sans-serif;border:1px solid #d0d5dd;border-radius:10px;padding:14px 16px;background:#fff;color:#101828;max-width:420px',
      row: 'display:flex;justify-content:space-between;gap:12px;padding:2px 0',
      muted: 'color:#667085',
      status: 'font-weight:700;margin-bottom:6px',
      btn: 'font:inherit;font-weight:600;border:1px solid #101828;border-radius:8px;padding:8px 14px;background:#101828;color:#fff;cursor:pointer',
      btn2: 'font:inherit;border:1px solid #d0d5dd;border-radius:8px;padding:8px 14px;background:#fff;color:#101828;cursor:pointer',
      acts: 'display:flex;flex-wrap:wrap;gap:8px;margin-top:10px',
      err: 'color:#b42318;margin-top:8px',
      input: 'font:inherit;border:1px solid #d0d5dd;border-radius:8px;padding:7px 10px;width:120px',
    };
    const fmtAmount = (v) => {
      const [int, frac] = String(v).split('.');
      return int.replace(/\B(?=(\d{3})+(?!\d))/g, ',') + (frac ? '.' + frac : '');
    };
    const fmtTime = (sec) => new Date(sec * 1000).toLocaleString('ja-JP', { dateStyle: 'medium', timeStyle: 'short' });
    const resolveEl = (target) => {
      const node = typeof target === 'string' ? document.querySelector(target) : target;
      if (!node) throw new EscrowError('bad_config', 'Target element not found');
      return node;
    };

    /** Render a pay button. `offer` is the payee's signOffer result (or a function returning it). opts: { onSuccess, onError, reserve } */
    // the passkey wallet opens a window: browsers allow that only inside the click itself, before anything is awaited
    const openWallet = () => {
      try {
        if (cfg.provider && typeof cfg.provider.open === 'function') cfg.provider.open();
      } catch (e) {
        /* the request itself reports it */
      }
    };
    function payButton(target, offer, opts) {
      const host = resolveEl(target);
      const wrap = el('div');
      const btn = el('button', CSS.btn, L.pay);
      const msg = el('div', CSS.muted + ';margin-top:6px');
      btn.type = 'button';
      btn.addEventListener('click', async () => {
        openWallet();
        btn.disabled = true;
        msg.style.cssText = CSS.muted + ';margin-top:6px';
        try {
          const o = typeof offer === 'function' ? await offer() : offer;
          const result = await checkout(o, { onStep: (s) => (msg.textContent = L.paying[s] || ''), reserve: opts && opts.reserve });
          if (opts && opts.onSuccess) opts.onSuccess(result);
        } catch (e) {
          msg.style.cssText = CSS.err;
          msg.textContent = e.message;
          if (opts && opts.onError) opts.onError(e);
        } finally {
          btn.disabled = false;
        }
      });
      wrap.append(btn, msg);
      host.replaceChildren(wrap);
      return { destroy: () => wrap.remove() };
    }

    /** Render the deal's state and the actions the connected account may take. opts: { dealId, account?, onChange(state), pollMs?, deliveryHash? } */
    function mount(target, opts) {
      const host = resolveEl(target);
      const box = el('div', CSS.box);
      host.replaceChildren(box);
      let busy = false;
      let lastError = '';
      let lastSig = '';
      let timer = null;
      let dead = false;

      async function run(name, s, arg) {
        busy = true;
        lastError = '';
        render(null);
        try {
          if (name === 'deliver') await api.deliver(opts.dealId, opts.deliveryHash ? await opts.deliveryHash() : ZERO32);
          else if (name === 'extend') await api.extend(opts.dealId, Math.max(s.deal.deliverBy, s.now) + 7 * DAY);
          else await api[name](opts.dealId, arg);
        } catch (e) {
          lastError = e.message;
        }
        busy = false;
        await refresh();
      }

      function render(s) {
        if (!s) {
          box.querySelectorAll('button,input').forEach((b) => (b.disabled = true));
          lastSig = '';
          return;
        }
        const d = s.deal;
        const sig = JSON.stringify([d.status, s.role, s.actions, d.rejectsLeft, d.deliverBy, s.reviewEndsAt, d.splitProposer, d.splitPayeeAmount, d.disputed, busy, lastError]);
        if (sig === lastSig) return;
        lastSig = sig;
        const kids = [el('div', CSS.status, L.status[d.status] + (s.role === 'other' ? '' : ' (' + L.role[s.role] + ')') + (d.disputed && d.status === 'delivered' ? ' · ' + L.disputed : ''))];
        const row = (k, v) => {
          const r = el('div', CSS.row);
          r.append(el('span', CSS.muted, k), el('span', '', v));
          kids.push(r);
        };
        if (d.exists) {
          row(L.amount, fmtAmount(d.amount) + ' ' + L.unit);
          if (d.feeRaw > 0n) row(L.fee, fmtAmount(d.fee) + ' ' + L.unit);
          if (d.status === 'offered' || d.status === 'funded') row(L.deliverBy, fmtTime(d.deliverBy));
          if (d.status === 'delivered') row(L.reviewEnds, fmtTime(s.reviewEndsAt));
          if (d.status !== 'closed') row(L.rejectsLeft, String(d.rejectsLeft));
          if (s.hasProposal) row(L.proposal, fmtAmount(d.splitPayeeAmount) + ' ' + L.unit);
        }
        const acts = el('div', CSS.acts);
        const primary = { accept: 1, deliver: 1, release: 1, releaseAfterReview: 1, acceptSplit: 1 };
        for (const a of s.actions) {
          if (a === 'proposeSplit') continue;
          const b = el('button', primary[a] ? CSS.btn : CSS.btn2, a === 'releaseAfterReview' && s.role !== 'payee' ? L.act.releaseAfterReviewOther : L.act[a]);
          b.type = 'button';
          b.dataset.action = a;
          b.disabled = busy;
          b.addEventListener('click', () => openWallet() || run(a, s, a === 'acceptSplit' ? d.splitPayeeAmount : undefined));
          acts.append(b);
        }
        if (s.role === 'other' && !account && !opts.account && d.status !== 'closed' && d.exists) {
          const b = el('button', CSS.btn2, L.connect);
          b.type = 'button';
          b.dataset.action = 'connect';
          b.addEventListener('click', async () => {
            openWallet();
            try {
              await connect();
            } catch (e) {
              lastError = e.message;
            }
            refresh();
          });
          acts.append(b);
        }
        kids.push(acts);
        if (s.actions.includes('proposeSplit')) {
          const line = el('div', CSS.acts);
          const input = el('input', CSS.input);
          input.inputMode = 'decimal';
          input.placeholder = L.splitInput;
          input.setAttribute('aria-label', L.splitInput);
          const b = el('button', CSS.btn2, L.act.proposeSplit);
          b.type = 'button';
          b.dataset.action = 'proposeSplit';
          b.disabled = busy;
          b.addEventListener('click', () => input.value && (openWallet() || run('proposeSplit', s, input.value)));
          line.append(input, b);
          kids.push(line);
        }
        if (busy) kids.push(el('div', CSS.muted + ';margin-top:8px', L.working));
        if (lastError) kids.push(el('div', CSS.err, lastError));
        box.replaceChildren(...kids);
      }

      // If the wallet was connected before, read the account without prompting.
      async function quietAccount() {
        if (account || opts.account) return;
        try {
          const list = await walletProvider().request({ method: 'eth_accounts', params: [] });
          if (list && list.length) account = list[0];
        } catch (e) {
          /* still render without a wallet */
        }
      }

      async function refresh() {
        if (dead) return;
        try {
          await quietAccount();
          const s = await state(opts.dealId, opts.account || account);
          if (!busy) render(s);
          if (opts.onChange) opts.onChange(s);
        } catch (e) {
          box.replaceChildren(el('div', CSS.err, e.message));
        }
      }

      refresh();
      if (opts.pollMs !== 0) timer = setInterval(() => !busy && refresh(), opts.pollMs || 5000);
      return {
        refresh,
        destroy() {
          dead = true;
          if (timer) clearInterval(timer);
          box.remove();
        },
      };
    }

    api.payButton = payButton;
    api.mount = mount;
    return api;
  }

  /**
   * What the terms mean in days. `payerDaysMax` is the longest the payer alone can keep the payee waiting after the
   * first delivery (every rejection and the dispute used at the last moment, the payee redelivering at once);
   * `afterLastDeliveryDaysMax` is the longest wait after the final delivery. Accepts UI terms or contract terms.
   */
  Yenrail.schedule = (t) => {
    const reviewDays = t.reviewPeriod != null ? Number(t.reviewPeriod) / DAY : t.reviewDays == null ? 14 : Number(t.reviewDays);
    const rejects = t.rejects == null ? 2 : Number(t.rejects);
    const disputeDays = DISPUTE_EXTENSION / DAY;
    return { reviewDays, rejects, disputeDays, payerDaysMax: reviewDays * (rejects + 1) + disputeDays, afterLastDeliveryDaysMax: reviewDays + disputeDays };
  };
  /**
   * A pay button for an invoice from server/checkout.cjs. Browser only. Fee-free: the buyer's tokens go straight to the shop.
   *   Yenrail.checkoutButton('#pay', { endpoint: '/pay', invoice: 'inv_...', onPaid(invoice) {}, helpUrl, locale: 'ja' })
   * opts: { endpoint, invoice, onPaid?, onReserved? (signed ahead, not paid yet), pollMs?, onError?, helpUrl? (how to get the token; JPYC has a default), explorer? (tx url prefix), provider?, locale? (default: the browser's language), labels?,
   *         wallet? (URL of a passkey wallet: buyers with no wallet app pay with a passkey), rpcUrl? (reads for the passkey wallet; default: through the wallet),
   *         yenGuide? (JPYC: a buyer short of JPYC is shown how to get exactly what is missing with yen at JPYC EX; false hides it, a string is another URL) }
   */
  const CHECKOUT_LABELS = {
    en: { sending: 'Payment sent. Waiting for the network to record it…', pay: 'Pay with wallet', passkey: 'Pay with passkey', walletApp: 'Pay with a wallet app', passkeyNote: 'No app needed: pay with your fingerprint, face or PIN.', to: 'To', paid: 'Paid', expired: 'This invoice has expired', cancelled: 'This invoice was cancelled', receipt: 'Receipt', connect: 'Connecting to your wallet…', sign: 'Confirm in your wallet…',
      send: 'Sending…', confirm: 'Confirming…', noFee: 'No fee. Paid straight to the shop.', noFeeSplit: 'Nothing added to the price. The shop is paid in the same transaction.', gasless: '', help: 'How to get ', short: 'Not enough balance: ', tx: 'Transaction',
      guide: ['Set up a wallet (MetaMask or another wallet app).', 'Get the token into that wallet (bank transfer; identity check the first time).', 'Come back to this page and pay.'], validUntil: 'This invoice is valid until ',
      reserve: 'Sign now, pay when it arrives', reserveNote: 'You can sign first. The payment runs by itself once the token reaches this wallet.',
      reserved: 'Signed. When the token reaches your wallet the payment runs by itself. You do not need to come back to this page.', reservedUntil: 'Your signature is valid until ',
      yenTitle: 'Get it with yen (JPYC EX, run by JPYC Inc.)', yenNeed: 'Short by {amount} JPYC (1 JPYC = 1 yen)',
      yenSteps: ['Open an account at JPYC EX (an identity check the first time).', "Register this wallet's address at JPYC EX:", 'Book {book} yen under 発行 (issue), then transfer exactly that amount from a bank account in your own name. A different amount or name, or a missed deadline, is not issued.', 'It reaches this wallet about {time} after the transfer is confirmed.'],
      yenMin: 'JPYC EX issues 3,000 yen or more at a time. What is left over stays in your wallet.', yenSplit: 'One issue is at most 1,000,000 yen: book it in parts.', yenOpen: 'Open JPYC EX', copy: 'Copy', copied: 'Copied', minutes: { short: '10 to 15 minutes', long: '15 to 25 minutes' } },
    ja: { sending: '支払いを送りました。ネットワークへの記録を待っています…', pay: 'ウォレットで支払い', passkey: 'パスキーで支払い', walletApp: 'ウォレットアプリで支払い', passkeyNote: 'アプリは要りません。指紋・顔・PIN で支払えます。', to: '宛先', paid: '支払い済み', expired: 'この請求は期限が切れました', cancelled: 'この請求は取り消されました', receipt: '領収書', connect: 'ウォレットにつないでいます…', sign: 'ウォレットで確認してください…',
      send: '送っています…', confirm: '確かめています…', noFee: '手数料なし。お店に直接届きます。', noFeeSplit: '上乗せなし。同じ取引の中でお店に届きます。', gasless: '', help: '手に入れ方: ', short: '残高が足りません: ', tx: '取引',
      guide: ['ウォレットを用意する（MetaMask などのアプリ）。', 'そのウォレットに通貨を入れる（銀行振込・初回は本人確認）。', 'このページに戻って払う。'], validUntil: 'この請求の期限: ',
      reserve: '先に署名', reserveNote: '先に署名だけ済ませられます。このウォレットに通貨が届いた時に、自動で支払われます。',
      reserved: '署名を受け取りました。ウォレットに通貨が届くと、自動で支払われます。このページに戻る必要はありません。', reservedUntil: '署名の期限: ',
      yenTitle: '円で用意する（JPYC 社の JPYC EX）', yenNeed: '足りない額: {amount} 円（1 JPYC = 1 円）',
      yenSteps: ['JPYC EX でアカウントを開く（初回は本人確認があります）。', 'JPYC EX に、このウォレットのアドレスを登録する:', '「発行」で {book} 円を予約し、表示された口座へ同じ額を本人名義で振り込む。金額・名義・期日のどれかが違うと発行されません。', '振込の確認から {time} ほどで、このウォレットに届きます。'],
      yenMin: 'JPYC EX の発行は 1 回 3,000 円からです。余った分はウォレットに残ります。', yenSplit: '1 回の発行は 100 万円までです。分けて予約してください。', yenOpen: 'JPYC EX を開く', copy: 'コピー', copied: 'コピーしました', minutes: { short: '10〜15 分', long: '15〜25 分' } },
  };
  // ───────── Priced in yen, paid in any coin (server/coin-checkout.cjs) ─────────
  //   <div id="pay"></div>
  //   Yenrail.coinButton('#pay', { endpoint: '/pay', invoice: id, onPaid })
  // The page shows the price in yen and, for each coin the shop takes, the amount that pays it now. The buyer picks
  // one. The chain's coin and plain tokens are sent from the buyer's wallet (they pay the gas); a token with signed
  // transfers (JPYC) takes one signature and no gas.
  const COIN_LABELS = {
    en: { yen: ' yen', choose: 'Pay with', gas: 'you pay the network fee', gasless: 'one signature', none: 'no price right now', until: 'These amounts hold until ', paid: 'Paid', expired: 'This invoice has expired', noWallet: 'A wallet app is needed to pay (for example MetaMask)', connect: 'Connecting to your wallet…', approve: 'Step 1 of 2: allow the payment in your wallet…', send: 'Confirm the payment in your wallet…', sign: 'Sign in your wallet…', wait: 'Waiting for the network…', tx: 'Transaction', again: 'Try again' },
    ja: { yen: ' 円', choose: '支払う通貨', gas: 'ネットワーク手数料はこのウォレットから', gasless: '署名 1 回', none: '今は金額を出せません', until: 'この金額の有効期限: ', paid: '支払い済み', expired: 'この請求は期限が切れました', noWallet: '支払いにはウォレットアプリが必要です（MetaMask など）', connect: 'ウォレットにつないでいます…', approve: '手順 1 / 2: ウォレットで支払いを許可してください…', send: 'ウォレットで支払いを確認してください…', sign: 'ウォレットで署名してください…', wait: 'ネットワークの反映を待っています…', tx: '取引', again: 'もう一度' },
  };
  Yenrail.coinButton = function (target, opts) {
    const o = opts || {};
    const browserJa = typeof navigator !== 'undefined' && /^ja/i.test(navigator.language || '');
    const lang = o.locale || (Yenrail.locale === 'ja' || browserJa ? 'ja' : 'en');
    const L = Object.assign({}, COIN_LABELS[lang === 'ja' ? 'ja' : 'en'], o.labels || {});
    const host = typeof target === 'string' ? document.querySelector(target) : target;
    if (!host) throw new EscrowError('bad_config', 'Target element not found');
    const endpoint = String(o.endpoint || '/pay').replace(/\/+$/, '');
    const wallet = () => o.provider || (typeof window !== 'undefined' ? window.ethereum : null) || null;
    const css = {
      box: 'font:14px/1.6 system-ui,sans-serif;border:1px solid #d0d5dd;border-radius:10px;padding:14px 16px;background:#fff;color:#101828;max-width:380px',
      amount: 'font-size:22px;font-weight:700;margin-bottom:2px', muted: 'color:#667085;font-size:13px', err: 'color:#b42318;margin-top:8px', ok: 'color:#067647;font-weight:700;margin-top:6px',
      opt: 'font:inherit;display:flex;justify-content:space-between;align-items:baseline;gap:12px;width:100%;text-align:left;border:1px solid #d0d5dd;border-radius:8px;padding:9px 12px;background:#fff;color:#101828;cursor:pointer;margin-top:8px',
      off: 'opacity:.5;cursor:default',
    };
    const el = (tag, style, text) => {
      const n = document.createElement(tag);
      if (style) n.style.cssText = style;
      if (text != null) n.textContent = text;
      return n;
    };
    const fmt = (v) => {
      const [i, f] = String(v).split('.');
      return i.replace(/\B(?=(\d{3})+(?!\d))/g, ',') + (f ? '.' + f : '');
    };
    // a long fraction is shown to 8 significant places; the wallet shows (and sends) the exact amount
    const short = (v) => {
      const [i, f] = String(v).split('.');
      if (!f || f.length <= 8) return fmt(v);
      const lead = f.match(/^0*/)[0].length;
      return fmt(i) + '.' + f.slice(0, Math.max(8, lead + 4)) + '…';
    };
    async function api(method, path, body) {
      const r = await fetch(endpoint + path, { method, headers: body ? { 'content-type': 'application/json' } : {}, body: body ? JSON.stringify(body) : undefined });
      const j = await r.json().catch(() => ({}));
      if (!r.ok) throw new EscrowError((j.error && j.error.code) || 'server_error', (j.error && j.error.message) || 'HTTP ' + r.status);
      return j;
    }
    const sleep = (ms) => new Promise((ok) => setTimeout(ok, ms));
    const box = el('div', css.box);
    host.replaceChildren(box);
    let inv = null;
    let busy = false;
    let step = '';
    let error = null;
    let timer = null;
    const load = async () => {
      inv = await api('GET', '/invoice/' + encodeURIComponent(o.invoice));
      return inv;
    };
    function render() {
      const kids = [];
      if (inv) {
        kids.push(el('div', css.amount, fmt(inv.amountYen) + L.yen));
        if (inv.memo) kids.push(el('div', '', inv.memo));
        if (inv.status === 'paid') {
          kids.push(el('div', css.ok, L.paid + (inv.paid ? ' · ' + short(inv.paid.amount) + ' ' + inv.paid.symbol : '')));
          if (inv.paid && inv.paid.txHash && o.explorer) {
            const a = el('a', css.muted, L.tx);
            a.href = o.explorer + inv.paid.txHash;
            a.target = '_blank';
            a.rel = 'noopener';
            kids.push(a);
          }
        } else if (inv.status === 'expired') {
          kids.push(el('div', css.err, L.expired));
        } else if (busy) {
          kids.push(el('div', css.muted, step));
        } else {
          kids.push(el('div', css.muted, L.choose));
          let until = 0;
          for (const opt of inv.options) {
            const b = el('button', css.opt + (opt.available ? '' : ';' + css.off));
            b.type = 'button';
            b.disabled = !opt.available;
            const left = el('span', 'font-weight:600', opt.symbol);
            const right = el('span', 'text-align:right');
            right.append(el('div', '', opt.available ? short(opt.amount) : L.none));
            if (opt.available) right.append(el('div', css.muted, opt.gasless ? L.gasless : L.gas));
            b.append(left, right);
            if (opt.available) {
              until = until ? Math.min(until, opt.validUntil) : opt.validUntil;
              b.onclick = () => pay(opt.symbol);
            }
            kids.push(b);
          }
          if (until) kids.push(el('div', css.muted + ';margin-top:8px', L.until + new Date(until * 1000).toLocaleTimeString(lang === 'ja' ? 'ja-JP' : 'en-US', { hour: '2-digit', minute: '2-digit' })));
        }
      }
      if (error) kids.push(el('div', css.err, error.message || String(error)));
      box.replaceChildren(...kids);
    }
    const receipt = async (p, hash) => {
      for (let i = 0; i < 600; i++) {
        const r = await p.request({ method: 'eth_getTransactionReceipt', params: [hash] });
        if (r) {
          if (r.status !== '0x1') throw new EscrowError('tx_failed', 'The transaction failed');
          return r;
        }
        await sleep(o.pollMs || 1500);
      }
      throw new EscrowError('timeout', 'The transaction was not mined in time');
    };
    // the server counts confirmations: ask again while it says the payment is still too new
    const confirm = async (hash) => {
      for (let i = 0; ; i++) {
        try {
          return await api('POST', '/confirm', { invoiceId: inv.id, txHash: hash });
        } catch (e) {
          if (!(e.code === 'pending' || e.code === 'not_found') || i > 200) throw e;
          await sleep(o.pollMs || 1500);
        }
      }
    };
    async function pay(symbol) {
      if (busy) return;
      busy = true;
      error = null;
      try {
        const p = wallet();
        if (!p) throw new EscrowError('no_wallet', L.noWallet);
        step = L.connect;
        render();
        const [from] = await p.request({ method: 'eth_requestAccounts' });
        const chain = Number(await p.request({ method: 'eth_chainId' }));
        if (chain !== inv.chainId) await p.request({ method: 'wallet_switchEthereumChain', params: [{ chainId: '0x' + inv.chainId.toString(16) }] });
        await load(); // the amount held now (a quote about to run out is replaced by the server)
        const opt = inv.options.find((x) => x.symbol === symbol && x.available);
        if (!opt) throw new EscrowError('no_rate', L.none);
        let done;
        if (opt.how === 'eip3009') {
          step = L.sign;
          render();
          const typed = { types: Object.assign({ EIP712Domain: [{ name: 'name', type: 'string' }, { name: 'version', type: 'string' }, { name: 'chainId', type: 'uint256' }, { name: 'verifyingContract', type: 'address' }] }, opt.typedData.types), primaryType: opt.typedData.primaryType, domain: opt.typedData.domain, message: Object.assign({}, opt.typedData.message, { from: from }) };
          const sig = await p.request({ method: 'eth_signTypedData_v4', params: [from, JSON.stringify(typed)] });
          step = L.wait;
          render();
          done = await api('POST', '/submit', { invoiceId: inv.id, symbol: symbol, payer: from, sig: { v: parseInt(sig.slice(130, 132), 16), r: sig.slice(0, 66), s: '0x' + sig.slice(66, 130) } });
        } else {
          if (opt.approve) {
            step = L.approve;
            render();
            await receipt(p, await p.request({ method: 'eth_sendTransaction', params: [{ from: from, to: opt.approve.to, data: opt.approve.data }] }));
          }
          step = L.send;
          render();
          const tx = { from: from, to: opt.tx.to, data: opt.tx.data };
          if (opt.tx.value) tx.value = opt.tx.value;
          const hash = await p.request({ method: 'eth_sendTransaction', params: [tx] });
          step = L.wait;
          render();
          await receipt(p, hash);
          done = await confirm(hash);
        }
        inv = Object.assign({}, inv, done, { options: [] });
        if (inv.status === 'paid' && o.onPaid) o.onPaid(inv);
      } catch (e) {
        error = e;
        if (o.onError) o.onError(e);
        await load().catch(() => {});
      } finally {
        busy = false;
        render();
      }
    }
    const ready = load().then(render, (e) => {
      error = e;
      render();
    });
    // amounts are held for a few minutes: fetch them again as they run out, while the buyer is still choosing
    timer = setInterval(() => {
      if (busy || !inv || inv.status !== 'open') return;
      const soon = inv.options.some((x) => x.available && x.validUntil * 1000 - Date.now() < 45000);
      if (soon || !inv.options.length) load().then(render, () => {});
    }, o.refreshMs || 15000);
    return {
      ready: ready,
      get invoice() {
        return inv;
      },
      pay: pay,
      destroy() {
        clearInterval(timer);
        host.replaceChildren();
      },
    };
  };

  Yenrail.checkoutButton = function (target, opts) {
    const o = opts || {};
    // Language: opts.locale, then Yenrail.locale = 'ja', then the browser's language.
    const browserJa = typeof navigator !== 'undefined' && /^ja/i.test(navigator.language || '');
    const lang = o.locale || (Yenrail.locale === 'ja' || browserJa ? 'ja' : 'en');
    const L = Object.assign({}, CHECKOUT_LABELS[lang === 'ja' ? 'ja' : 'en'], o.labels || {});
    // Where to get the token. JPYC is issued by JPYC Inc. at this address; pass helpUrl for other tokens, or false to hide the link.
    const helpUrlFor = (inv) => (o.helpUrl === false ? null : o.helpUrl || (inv && inv.symbol === 'JPYC' ? 'https://jpyc.co.jp/' : null));
    const host = typeof target === 'string' ? document.querySelector(target) : target;
    if (!host) throw new EscrowError('bad_config', 'Target element not found');
    const endpoint = String(o.endpoint || '/pay').replace(/\/+$/, '');
    const passkey = o.wallet ? Yenrail.passkeyWallet({ url: o.wallet, rpcUrl: o.rpcUrl }) : null;
    const injected = () => o.provider || (typeof window !== 'undefined' ? window.ethereum : null) || null;
    let via = null; // 'passkey' or 'app': how the buyer chose to pay (kept for signing ahead)
    const css = {
      box: 'font:14px/1.6 system-ui,sans-serif;border:1px solid #d0d5dd;border-radius:10px;padding:14px 16px;background:#fff;color:#101828;max-width:380px',
      amount: 'font-size:22px;font-weight:700;margin-bottom:2px', muted: 'color:#667085', err: 'color:#b42318;margin-top:8px', ok: 'color:#067647;font-weight:700;margin-top:6px',
      btn: 'font:inherit;font-weight:600;border:1px solid #101828;border-radius:8px;padding:9px 16px;background:#101828;color:#fff;cursor:pointer;margin-top:10px;width:100%',
      btn2: 'font:inherit;border:1px solid #d0d5dd;border-radius:8px;padding:8px 16px;background:#fff;color:#101828;cursor:pointer;margin-top:10px;width:100%',
    };
    const el = (tag, style, text) => {
      const n = document.createElement(tag);
      if (style) n.style.cssText = style;
      if (text != null) n.textContent = text;
      return n;
    };
    const fmt = (v) => {
      const [i, f] = String(v).split('.');
      return i.replace(/\B(?=(\d{3})+(?!\d))/g, ',') + (f ? '.' + f : '');
    };
    const shortAddr = (a) => a.slice(0, 6) + '…' + a.slice(-4);
    async function api(method, path, body) {
      const r = await fetch(endpoint + path, { method, headers: body ? { 'content-type': 'application/json' } : {}, body: body ? JSON.stringify(body) : undefined });
      const j = await r.json().catch(() => ({}));
      if (!r.ok) throw new EscrowError((j.error && j.error.code) || 'server_error', (j.error && j.error.message) || 'HTTP ' + r.status);
      return j;
    }
    const box = el('div', css.box);
    host.replaceChildren(box);
    let inv = null;
    let busy = false;
    let step = '';
    let error = null;
    let poll = null;
    let short = null; // { payer, need }: the wallet and the whole yen it lacks, once read (JPYC)
    const when = (ms) => new Date(ms).toLocaleString(lang === 'ja' ? 'ja-JP' : 'en-US', { dateStyle: 'medium', timeStyle: 'short' });
    const guideNodes = () => {
      const out = [];
      const list = el('ol', 'margin:8px 0 0;padding-left:20px');
      for (const line of L.guide) list.append(el('li', '', line));
      out.push(list);
      const url = helpUrlFor(inv);
      if (url) {
        const a = el('a', '', L.help + (inv && inv.symbol ? inv.symbol : ''));
        a.href = url;
        a.target = '_blank';
        a.rel = 'noopener';
        out.push(a);
      }
      return out;
    };

    // JPYC: say how to get exactly what is missing with yen, at JPYC Inc.'s own service. This page only explains; the
    // buyer does it there, in their own name (the shop and this project never take yen or hold JPYC for anyone).
    const yenGuide = () => !!inv && inv.symbol === 'JPYC' && o.yenGuide !== false;
    const yenNodes = () => {
      const out = [el('div', 'font-weight:600;margin-top:10px', L.yenTitle)];
      let need = short ? short.need : null;
      if (need == null) {
        const [i, f] = String(inv.amount).split('.');
        need = BigInt(i) + (f && /[1-9]/.test(f) ? 1n : 0n);
      }
      const amount = fmt(need.toString());
      // JPYC EX issues from 3,000 to 1,000,000 yen at a time (its pre-contract document; docs/LEGAL.ja.md 2)
      const book = need < 3000n ? 3000n : need;
      out.push(el('div', '', L.yenNeed.replace('{amount}', amount)));
      const time = [43114, 8217].includes(Number(inv.chainId)) ? L.minutes.short : L.minutes.long; // JPYC EX: Polygon and Ethereum 15-25 min, Avalanche and Kaia 10-15
      const list = el('ol', 'margin:6px 0 0;padding-left:20px');
      L.yenSteps.forEach((line, n) => {
        const li = el('li', '', line.replace('{amount}', amount).replace('{book}', fmt(book.toString())).replace('{time}', time || ''));
        if (n === 1 && short && short.payer) {
          const row = el('div', 'display:flex;gap:6px;align-items:center;margin-top:2px');
          const code = el('code', 'font:12px ui-monospace,Menlo,Consolas,monospace;word-break:break-all', short.payer);
          const b = el('button', 'font:inherit;font-size:12px;border:1px solid #d0d5dd;border-radius:6px;padding:2px 8px;background:#fff;color:#101828;cursor:pointer;flex:none', L.copy);
          b.type = 'button';
          b.dataset.action = 'copy-address';
          b.addEventListener('click', () => {
            if (typeof navigator !== 'undefined' && navigator.clipboard) navigator.clipboard.writeText(short.payer).then(() => (b.textContent = L.copied), () => {});
          });
          row.append(code, b);
          li.append(row);
        }
        list.append(li);
      });
      out.push(list);
      if (book > need) out.push(el('div', css.muted, L.yenMin));
      if (need > 1000000n) out.push(el('div', css.muted, L.yenSplit));
      const a = el('a', '', L.yenOpen);
      a.href = typeof o.yenGuide === 'string' ? o.yenGuide : 'https://ex.jpyc.co.jp/';
      a.target = '_blank';
      a.rel = 'noopener';
      out.push(a);
      return out;
    };

    function render() {
      const kids = [];
      if (inv) {
        kids.push(el('div', css.amount, fmt(inv.amount) + (inv.symbol ? ' ' + inv.symbol : '')));
        if (inv.memo) kids.push(el('div', '', inv.memo));
        kids.push(el('div', css.muted, L.to + ' ' + shortAddr(inv.payee)));
        kids.push(el('div', css.muted, (inv.splitter ? L.noFeeSplit : L.noFee) + (inv.gasless && L.gasless ? ' ' + L.gasless : '')));
        if (inv.status === 'reserved') {
          // signed ahead: the buyer only has to get the token into the wallet
          kids.push(el('div', css.ok, L.reserved));
          kids.push(...(yenGuide() ? yenNodes() : guideNodes().slice(1)));
          kids.push(el('div', css.muted, L.reservedUntil + when(inv.reservedUntil || inv.expiresAt)));
        } else if (inv.status === 'open' && inv.sending) {
          // sent, not yet read back from the chain: no second payment button while it is on its way
          kids.push(el('div', css.ok, L.sending));
        } else if (inv.status === 'paid') {
          kids.push(el('div', css.ok, L.paid));
          if (inv.txHash && o.explorer) {
            const a = el('a', css.muted, L.tx);
            a.href = o.explorer + inv.txHash;
            a.target = '_blank';
            a.rel = 'noopener';
            kids.push(a);
          }
          if (o.receipt) {
            // the shop's receipt page for this invoice (server/receipt.cjs), opened in a new tab
            const r = el('a', css.muted, L.receipt);
            r.href = String(o.endpoint).replace(/\/$/, '') + '/invoice/' + encodeURIComponent(inv.id) + '/receipt';
            r.target = '_blank';
            r.rel = 'noopener';
            kids.push(r);
          }
        } else if (inv.status === 'cancelled') {
          kids.push(el('div', css.err, L.cancelled));
        } else if (Date.now() > inv.expiresAt) {
          kids.push(el('div', css.err, L.expired));
        } else {
          // The passkey wallet needs the shop to send the payment (gasless). A wallet app works either way.
          const withPasskey = !!passkey && inv.gasless;
          const withApp = !!injected() || !withPasskey;
          const button = (label, how, style) => {
            const b = el('button', style, busy && via === how ? L[step] || '…' : label);
            b.type = 'button';
            b.disabled = busy;
            b.dataset.action = how;
            b.addEventListener('click', () => pay(false, how));
            return b;
          };
          if (withPasskey) {
            kids.push(button(L.passkey, 'passkey', css.btn));
            kids.push(el('div', css.muted + ';margin-top:4px;font-size:13px', L.passkeyNote));
          }
          if (withApp) kids.push(button(withPasskey ? L.walletApp : L.pay, 'app', withPasskey ? css.btn2 : css.btn));
        }
      }
      if (error) {
        kids.push(el('div', css.err, error.message));
        // A buyer without a wallet or without the token: say what to do, and that the invoice waits for them.
        if (error.code === 'no_wallet' || error.code === 'insufficient_balance') {
          kids.push(...(yenGuide() ? yenNodes() : guideNodes()));
          if (inv) kids.push(el('div', css.muted, L.validUntil + when(inv.expiresAt)));
          // with a wallet but no balance yet, the buyer can sign first and let the payment run when the token arrives
          if (inv && inv.reservable && error.code === 'insufficient_balance' && inv.status === 'open' && Date.now() < inv.expiresAt) {
            kids.push(el('div', css.muted + ';margin-top:8px', L.reserveNote));
            const b = el('button', css.btn2, busy ? L[step] || '…' : L.reserve);
            b.type = 'button';
            b.disabled = busy;
            b.dataset.action = 'reserve';
            b.addEventListener('click', () => pay(true, via));
            kids.push(b);
          }
        }
      }
      box.replaceChildren(...kids);
    }
    const setStep = (s) => {
      step = s;
      render();
    };

    // While an invoice is signed ahead, look now and then: the server pays it when the token arrives.
    const waiting = (x) => !!x && (x.status === 'reserved' || (x.status === 'open' && !!x.sending));
    function watchReserved() {
      if (poll || !waiting(inv)) return;
      poll = setInterval(async () => {
        try {
          const next = await api('GET', '/invoice/' + encodeURIComponent(inv.id));
          if (next.status === inv.status && !!next.sending === !!inv.sending) return;
          inv = next;
          if (!waiting(inv)) {
            clearInterval(poll);
            poll = null;
          }
          render();
          if (inv.status === 'paid' && o.onPaid) o.onPaid(inv);
        } catch (e) {
          /* keep looking */
        }
      }, o.pollMs || (inv.sending ? 3000 : 10000));
    }

    async function pay(ahead, how) {
      busy = true;
      via = how || via || 'app';
      if (ahead !== true) error = null;
      try {
        // The wallet window has to open in the click itself, before anything is awaited, or the browser blocks it.
        if (via === 'passkey') passkey.open();
        const p = Yenrail({ token: inv.token, tokenName: inv.tokenName, tokenVersion: inv.tokenVersion, decimals: inv.decimals, chainId: inv.chainId, provider: via === 'passkey' ? passkey : o.provider, payMethod: 'eip3009' });
        setStep('connect');
        const payer = await p.connect();
        const have = await p.balance(payer);
        const gap = parseUnits(inv.amount, inv.decimals) - parseUnits(have, inv.decimals);
        const unit = 10n ** BigInt(inv.decimals);
        short = gap > 0n ? { payer, need: (gap + unit - 1n) / unit } : null; // whole yen, rounded up
        if (ahead !== true && gap > 0n) throw new EscrowError('insufficient_balance', L.short + fmt(have) + (inv.symbol ? ' ' + inv.symbol : ''));
        setStep('sign');
        // an immediate payment is signed for 30 minutes at most; a signature made ahead lasts as long as the invoice
        const minutesLeft = Math.max(1, Math.min(ahead === true ? Infinity : 30, Math.floor((inv.expiresAt - Date.now()) / 60000)));
        // With a splitter the buyer still signs once; the contract pays the shop and the fee in one transaction.
        const split = !!inv.splitter;
        const d = split
          ? await p.signSplit({ splitter: inv.splitter, orderId: inv.id, payee: inv.payee, amount: inv.amount, fee: inv.fee, feeRecipient: inv.feeRecipient, validMinutes: minutesLeft, memo: inv.memo, ahead: ahead === true })
          : await p.signDirect({ orderId: inv.id, payee: inv.payee, amount: inv.amount, validMinutes: minutesLeft, memo: inv.memo, ahead: ahead === true });
        const sig = split ? d.sig : d.transfers[0].sig;
        if (typeof sig === 'string') throw new EscrowError('bad_signature', 'This payment method needs a signature from an externally owned account');
        if (ahead === true) {
          setStep('send');
          inv = await api('POST', '/reserve', { invoiceId: inv.id, payer: d.payer, validBefore: d.validBefore, sig });
          error = null;
        } else if (inv.gasless) {
          setStep('send');
          inv = await api('POST', '/submit', { invoiceId: inv.id, payer: d.payer, validBefore: d.validBefore, sig });
        } else {
          setStep('send');
          const txHash = split ? (await p.submitSplit(d)).txHash : (await p.submitDirect(d)).txHashes[0];
          setStep('confirm');
          for (let i = 0; ; i++) {
            try {
              inv = await api('POST', '/confirm', { invoiceId: inv.id, txHash });
              break;
            } catch (e) {
              if (e.code !== 'pending' || i > 60) throw e;
              await new Promise((r) => setTimeout(r, 2000));
            }
          }
        }
        busy = false;
        render();
        if (inv.status === 'paid' && o.onPaid) o.onPaid(inv);
        if (inv.status === 'reserved') {
          if (o.onReserved) o.onReserved(inv);
          watchReserved();
        }
      } catch (e) {
        // the server may have sent the payment although its reply failed: read the invoice before showing an error
        const now = inv && (await api('GET', '/invoice/' + encodeURIComponent(inv.id)).catch(() => null));
        if (now && (now.status === 'paid' || waiting(now))) {
          inv = now;
          busy = false;
          error = null;
          render();
          if (inv.status === 'paid' && o.onPaid) o.onPaid(inv);
          watchReserved();
          return;
        }
        busy = false;
        error = e instanceof EscrowError ? e : new EscrowError('error', (e && e.message) || String(e));
        error.message = tr(error.message);
        render();
        if (o.onError) o.onError(error);
      }
    }

    const ready = api('GET', '/invoice/' + encodeURIComponent(o.invoice)).then(
      (j) => {
        inv = j;
        render();
        watchReserved();
      },
      (e) => {
        error = e;
        render();
      },
    );
    return {
      ready,
      get invoice() {
        return inv;
      },
      destroy: () => {
        if (poll) clearInterval(poll);
        if (passkey) passkey.close();
        box.remove();
      },
    };
  };

  /**
   * A wallet with no app to install: the passkey wallet (wallet/ in this package), opened in a popup on its own origin.
   * An EIP-1193 provider. The buyer signs in with a passkey and approves each signature in that window; this page never
   * sees a key. Reads go to rpcUrl if given, otherwise through the wallet window.
   *   const provider = Yenrail.passkeyWallet({ url: 'https://wallet.example/' });
   * Browsers only open popups from a click: call provider.open() at the start of the click handler (checkoutButton does).
   */
  // ───────── Subscription button (server/subscriptions.cjs) ─────────
  const SUBSCRIBE_LABELS = {
    en: { subscribe: 'Subscribe', cancel: 'Cancel subscription', every: (d) => (d === 30 ? 'per 30 days' : d === 7 ? 'per week' : d === 365 ? 'per year' : 'every ' + d + ' days'),
      times: (n) => 'up to ' + n + ' payments', to: 'To', active: 'Active', cancelled: 'Cancelled', completed: 'Finished', paidCount: (n) => n + ' paid', next: 'Next payment: ',
      note: 'Two confirmations in your wallet: a spending limit for this subscription, then the subscription itself. Cancel at any time.',
      missedNote: 'A payment that could not be taken in its period is skipped, never taken later.', connect: 'Connecting…', sign: 'Confirm in your wallet…', send: 'Starting…', cancelling: 'Cancelling…',
      noWallet: 'No wallet found. Install a wallet app, or use the passkey wallet.', passkey: 'Subscribe with a passkey', walletApp: 'Subscribe with a wallet app',
      cancelPasskey: 'Cancel with the passkey', cancelApp: 'Cancel with the wallet app', wrongWallet: 'This wallet is not the one that subscribed. Use the other one.' },
    ja: { subscribe: '定期払いを申し込む', cancel: '解約する', every: (d) => (d === 30 ? '30 日ごと' : d === 7 ? '毎週' : d === 365 ? '毎年' : d + ' 日ごと'),
      times: (n) => '最大 ' + n + ' 回', to: '支払い先', active: '利用中', cancelled: '解約済み', completed: '終了', paidCount: (n) => n + ' 回支払い済み', next: '次の支払い: ',
      note: 'ウォレットで 2 回確認します（この定期払いに使える上限と、定期払いの中身）。いつでも解約できます。',
      missedNote: 'その回の期間に払えなかった分は、後から引き落とされません。', connect: 'ウォレットにつないでいます…', sign: 'ウォレットで確認してください…', send: '始めています…', cancelling: '解約しています…',
      noWallet: 'ウォレットが見つかりません。ウォレットアプリを入れるか、パスキーの財布を使ってください。', passkey: 'パスキーで申し込む', walletApp: 'ウォレットアプリで申し込む',
      cancelPasskey: 'パスキーで解約する', cancelApp: 'ウォレットアプリで解約する', wrongWallet: '申し込んだ時と別のウォレットです。もう一方で解約してください。' },
  };
  /**
   * Yenrail.subscribeButton('#sub', { endpoint: '/subs', subscription: 'sub_…', wallet?: passkeyWalletUrl, locale?, onActive?, onCancelled? })
   * Shows the plan, asks the buyer's wallet for the two signatures, and lets the buyer cancel later with one more.
   */
  Yenrail.subscribeButton = function (target, opts) {
    const o = opts || {};
    const browserJa = typeof navigator !== 'undefined' && /^ja/i.test(navigator.language || '');
    const lang = o.locale || (Yenrail.locale === 'ja' || browserJa ? 'ja' : 'en');
    const L = Object.assign({}, SUBSCRIBE_LABELS[lang === 'ja' ? 'ja' : 'en'], o.labels || {});
    const host = typeof target === 'string' ? document.querySelector(target) : target;
    if (!host) throw new EscrowError('bad_config', 'Target element not found');
    const endpoint = String(o.endpoint || '/subs').replace(/\/+$/, '');
    const passkey = o.wallet ? Yenrail.passkeyWallet({ url: o.wallet, rpcUrl: o.rpcUrl }) : null;
    const injected = () => o.provider || (typeof window !== 'undefined' ? window.ethereum : null) || null;
    const css = {
      box: 'font:14px/1.6 system-ui,sans-serif;border:1px solid #d0d5dd;border-radius:10px;padding:14px 16px;background:#fff;color:#101828;max-width:380px',
      amount: 'font-size:22px;font-weight:700;margin-bottom:2px', muted: 'color:#667085', err: 'color:#b42318;margin-top:8px', ok: 'color:#067647;font-weight:700;margin-top:6px',
      btn: 'font:inherit;font-weight:600;border:1px solid #101828;border-radius:8px;padding:9px 16px;background:#101828;color:#fff;cursor:pointer;margin-top:10px;width:100%',
      btn2: 'font:inherit;border:1px solid #d0d5dd;border-radius:8px;padding:8px 16px;background:#fff;color:#101828;cursor:pointer;margin-top:10px;width:100%',
    };
    const el = (tag, style, text) => {
      const n = document.createElement(tag);
      if (style) n.style.cssText = style;
      if (text != null) n.textContent = text;
      return n;
    };
    const fmt = (v) => {
      const [i, f] = String(v).split('.');
      return i.replace(/\B(?=(\d{3})+(?!\d))/g, ',') + (f ? '.' + f : '');
    };
    const when = (ms) => new Date(ms).toLocaleString(lang === 'ja' ? 'ja-JP' : 'en-US', { dateStyle: 'medium' });
    async function api(method, path, body) {
      const r = await fetch(endpoint + path, { method, headers: body ? { 'content-type': 'application/json' } : {}, body: body ? JSON.stringify(body) : undefined });
      const j = await r.json().catch(() => ({}));
      if (!r.ok) throw new EscrowError((j.error && j.error.code) || 'server_error', (j.error && j.error.message) || 'HTTP ' + r.status);
      return j;
    }
    const box = el('div', css.box);
    host.replaceChildren(box);
    let sub = null;
    let busy = false;
    let step = '';
    let error = null;
    let wallet = null;
    const id = encodeURIComponent(o.subscription);

    function render() {
      const kids = [];
      if (sub) {
        kids.push(el('div', css.amount, fmt(sub.amount) + (sub.symbol ? ' ' + sub.symbol : '')));
        kids.push(el('div', '', L.every(Math.round(sub.interval / 86400)) + ' / ' + L.times(sub.periods)));
        if (sub.memo) kids.push(el('div', '', sub.memo));
        kids.push(el('div', css.muted, L.to + ' ' + sub.payee.slice(0, 6) + '…' + sub.payee.slice(-4)));
        if (sub.status === 'open') {
          kids.push(el('div', css.muted + ';margin-top:6px;font-size:13px', L.note));
          const button = (label, how, style) => {
            const b = el('button', style, busy ? L[step] || '…' : label);
            b.type = 'button';
            b.disabled = busy;
            b.dataset.action = how;
            b.addEventListener('click', () => subscribe(how));
            return b;
          };
          if (passkey) kids.push(button(L.passkey, 'passkey', css.btn));
          if (injected() || !passkey) kids.push(button(passkey ? L.walletApp : L.subscribe, 'app', passkey ? css.btn2 : css.btn));
        } else {
          kids.push(el('div', css.ok, L[sub.status] || sub.status));
          kids.push(el('div', css.muted, L.paidCount(sub.collected)));
          if (sub.status === 'active' && sub.nextAt) kids.push(el('div', css.muted, L.next + when(sub.nextAt)));
          if (sub.missed) kids.push(el('div', css.muted, L.missedNote));
          if (sub.status === 'active') {
            const cancelButton = (label, how) => {
              const b = el('button', css.btn2, busy ? L[step] || '…' : label);
              b.type = 'button';
              b.disabled = busy;
              b.dataset.action = 'cancel';
              b.dataset.wallet = how;
              b.addEventListener('click', () => cancel(how));
              return b;
            };
            const both = passkey && injected();
            if (passkey) kids.push(cancelButton(both ? L.cancelPasskey : L.cancel, 'passkey'));
            if (injected() || !passkey) kids.push(cancelButton(both ? L.cancelApp : L.cancel, 'app'));
          }
        }
      }
      if (error) kids.push(el('div', css.err, error.message));
      box.replaceChildren(...kids);
    }
    const setStep = (s) => {
      step = s;
      render();
    };
    async function account(how) {
      // the passkey window has to open in the click itself, before anything is awaited
      if (how === 'passkey') passkey.open();
      wallet = how === 'passkey' ? passkey : injected();
      if (!wallet) throw new EscrowError('no_wallet', L.noWallet);
      setStep('connect');
      const [a] = await wallet.request({ method: 'eth_requestAccounts' });
      return a;
    }
    const signTyped = (from, t) => wallet.request({ method: 'eth_signTypedData_v4', params: [from, JSON.stringify(Object.assign({ types: Object.assign({ EIP712Domain: domainFields(t.domain) }, t.types) }, { domain: t.domain, primaryType: t.primaryType, message: t.message }))] });
    const domainFields = (d) => ['name', 'version', 'chainId', 'verifyingContract'].filter((k) => d[k] != null).map((k) => ({ name: k, type: k === 'chainId' ? 'uint256' : k === 'verifyingContract' ? 'address' : 'string' }));

    async function subscribe(how) {
      busy = true;
      error = null;
      try {
        const payer = await account(how);
        const p = await api('POST', '/prepare', { subscriptionId: o.subscription, payer });
        setStep('sign');
        const permitSig = await signTyped(payer, p.permit);
        const mandateSig = await signTyped(payer, p.mandate);
        setStep('send');
        sub = await api('POST', '/begin', { subscriptionId: o.subscription, mandateSig, permitSig });
        if (o.onActive) o.onActive(sub);
      } catch (e) {
        error = e;
      }
      busy = false;
      render();
    }
    async function cancel(how) {
      busy = true;
      error = null;
      try {
        // the passkey window has to open in the click itself (Safari allows no wait before it), so the buyer
        // picks the wallet they subscribed with on the button, and it is opened before anything is awaited
        const from = await account(how);
        if (sub && sub.payer && String(from).toLowerCase() !== sub.payer.toLowerCase()) throw new EscrowError('wrong_wallet', L.wrongWallet);
        const req = await api('GET', '/subscription/' + id + '/cancel');
        setStep('cancelling');
        const sig = await signTyped(from, req);
        sub = await api('POST', '/cancel', { subscriptionId: o.subscription, by: from, deadline: req.message.deadline, sig });
        if (o.onCancelled) o.onCancelled(sub);
      } catch (e) {
        error = e;
      }
      busy = false;
      render();
    }
    api('GET', '/subscription/' + id).then((s) => {
      sub = s;
      render();
    }, (e) => {
      error = e;
      render();
    });
    return { reload: () => api('GET', '/subscription/' + id).then((s) => ((sub = s), render(), s)) };
  };

  Yenrail.passkeyWallet = function (opts) {
    const o = opts || {};
    if (typeof window === 'undefined') throw new EscrowError('bad_config', 'The passkey wallet runs in a browser');
    if (!o.url) throw new EscrowError('bad_config', 'The wallet URL is required');
    const url = new URL(o.url, window.location.href);
    url.hash = 'popup';
    const origin = url.origin;
    const reader = o.rpcUrl ? httpProvider(new URL(o.rpcUrl, window.location.href).href) : null;
    let win = null;
    let ready = null;
    let readyGate = null;
    let timer = null;
    let seq = 0;
    let account = null;
    let hint = null;
    const pending = new Map();
    const closedError = () => Object.assign(new Error('The wallet window was closed'), { code: 4001 });
    function gone() {
      clearInterval(timer);
      win = null;
      if (readyGate) readyGate.reject(closedError());
      readyGate = null;
      for (const [, p] of pending) p.reject(closedError());
      pending.clear();
    }
    window.addEventListener('message', (e) => {
      if (e.origin !== origin || !win || e.source !== win || !e.data) return;
      if (e.data.ep === 'ready') {
        if (readyGate) readyGate.resolve();
        readyGate = null;
        return;
      }
      if (e.data.ep !== 'res') return;
      const p = pending.get(e.data.id);
      if (!p) return;
      pending.delete(e.data.id);
      if (e.data.error) p.reject(Object.assign(new Error(e.data.error.message || 'Wallet error'), { code: e.data.error.code }));
      else p.resolve(e.data.result);
    });
    function open() {
      if (win && !win.closed) {
        win.focus();
        return win;
      }
      const w = 440;
      const h = 720;
      const left = Math.max(0, Math.round((window.screenX || 0) + ((window.outerWidth || w) - w) / 2));
      const top = Math.max(0, Math.round((window.screenY || 0) + 40));
      win = window.open(url.href, 'yenrail-wallet', 'popup=yes,width=' + w + ',height=' + h + ',left=' + left + ',top=' + top);
      if (!win) throw new EscrowError('popup_blocked', 'The wallet window was blocked. Allow pop-ups for this site and try again');
      ready = new Promise((resolve, reject) => (readyGate = { resolve, reject }));
      ready.catch(() => {});
      clearInterval(timer);
      timer = setInterval(() => {
        if (win && win.closed) gone();
      }, 400);
      return win;
    }
    async function ask(method, params) {
      open();
      await ready;
      const id = ++seq;
      return new Promise((resolve, reject) => {
        pending.set(id, { resolve, reject });
        win.postMessage({ ep: 'req', id, method, params: params || [], hint }, origin);
      });
    }
    const provider = {
      isPasskeyWallet: true,
      open,
      /** What the next signature pays for: the wallet shows it, after checking it against what is signed. */
      describe(h) {
        hint = h ? JSON.parse(JSON.stringify(h, (k, v) => (typeof v === 'bigint' ? v.toString() : v))) : null;
      },
      close() {
        clearInterval(timer);
        if (win && !win.closed) win.close();
        win = null;
      },
      async request(req) {
        const method = req.method;
        const params = req.params || [];
        if (method === 'eth_requestAccounts') {
          const r = await ask(method, params);
          account = r[0];
          return r;
        }
        if (method === 'eth_accounts') return account ? [account] : [];
        if (method === 'wallet_switchEthereumChain') {
          const want = BigInt(params[0] && params[0].chainId);
          if (want !== BigInt(await provider.request({ method: 'eth_chainId' }))) throw Object.assign(new Error('The wallet is on another network'), { code: 4902 });
          return null;
        }
        if (method === 'personal_sign' || method === 'yenrail_receivingKey') return ask(method, params);
        if (method === 'eth_signTypedData_v4') {
          try {
            return await ask(method, params);
          } finally {
            hint = null;
          }
        }
        if (method === 'eth_chainId' || !reader) return ask(method, params);
        return reader.request({ method, params });
      },
    };
    return provider;
  };

  // ───────── Marketplace (server/marketplace.cjs) ─────────
  // A site's own users, signed in through a short-lived token the site's server asks for (POST /v1/sessions).
  //   const m = Yenrail.market({ endpoint: '/market', token: () => fetch('/my/escrow-token').then(r => r.text()) });
  //   await m.registerWallet({ consent: (await m.config()).consent.version });
  //   await m.agree(dealId);  await m.pay(dealId);  await m.act(dealId, 'deliver', fileHash);
  Yenrail.market = function (opts) {
    const o = opts || {};
    const base = String(o.endpoint || '/market').replace(/\/+$/, '');
    let cachedToken = null;
    const tokenOf = async (fresh) => {
      if (typeof o.token !== 'function') return o.token;
      if (!cachedToken || fresh) cachedToken = await o.token();
      return cachedToken;
    };
    async function call(method, path, body, retried) {
      const t = await tokenOf(false);
      const r = await fetch(base + path, { method, headers: Object.assign(body ? { 'content-type': 'application/json' } : {}, t ? { authorization: 'Bearer ' + t } : {}), body: body ? JSON.stringify(body) : undefined });
      const j = await r.json().catch(() => ({}));
      if (r.status === 401 && typeof o.token === 'function' && !retried) {
        await tokenOf(true); // the sign-in expired: ask the site for a new one, once
        return call(method, path, body, true);
      }
      if (!r.ok) throw new EscrowError((j.error && j.error.code) || 'server_error', (j.error && j.error.message) || 'HTTP ' + r.status);
      return j;
    }
    let cfgP = null;
    const config = () => cfgP || (cfgP = call('GET', '/config').catch((e) => { cfgP = null; throw e; }));
    let prov = null;
    async function provider() {
      if (prov) return prov;
      const c = await config();
      const inj = o.provider || (typeof window !== 'undefined' ? window.ethereum : null);
      if (inj) return (prov = inj);
      const url = o.wallet || c.walletUrl;
      if (url) return (prov = Yenrail.passkeyWallet({ url, rpcUrl: o.rpcUrl || c.rpcUrl || undefined }));
      throw new EscrowError('no_wallet', tr('No wallet: install a wallet app, or set walletUrl on the server'));
    }
    const usesPasskey = async () => !!(await provider()).isPasskeyWallet;
    async function account() {
      const p = await provider();
      const list = await p.request({ method: 'eth_requestAccounts' });
      if (!list || !list[0]) throw new EscrowError('no_account', tr('The wallet gave no account'));
      return list[0];
    }
    async function onChain() {
      const p = await provider();
      if (p.isPasskeyWallet) return;
      const c = await config();
      const now = parseInt(await p.request({ method: 'eth_chainId' }), 16);
      if (now === Number(c.chainId)) return;
      await p.request({ method: 'wallet_switchEthereumChain', params: [{ chainId: '0x' + Number(c.chainId).toString(16) }] });
    }
    async function signTyped(typedData, hint) {
      await onChain();
      const p = await provider();
      const who = await account();
      if (hint && typeof p.describe === 'function') p.describe(hint);
      return p.request({ method: 'eth_signTypedData_v4', params: [who, JSON.stringify(typedData)] });
    }
    async function sdk(as) {
      const c = await config();
      await onChain();
      return Yenrail({ contract: c.escrow, token: c.token, tokenName: c.tokenName, tokenVersion: c.tokenVersion, decimals: c.decimals, chainId: c.chainId,
        provider: await provider(), account: as || (await account()), rpcUrl: o.rpcUrl || c.rpcUrl || undefined, relay: (tx) => call('POST', '/me/relay', tx) });
    }
    const utf8Hex = (text) => '0x' + Array.from(new TextEncoder().encode(text), (b) => b.toString(16).padStart(2, '0')).join('');
    return {
      config,
      call,
      provider,
      usesPasskey,
      me: () => call('GET', '/me'),
      /** Prove the wallet is the user's (one signed message, no gas) and agree to the site's terms of this version. */
      async registerWallet(input) {
        const who = await account();
        // the passkey wallet also gives a receiving key, so every deal pays this user at a new address
        let receiveXpub;
        if (!(input && input.receivingKey === false) && (await usesPasskey())) receiveXpub = await (await provider()).request({ method: 'yenrail_receivingKey', params: [] });
        const { message } = await call('POST', '/me/wallet/challenge', receiveXpub ? { receiveXpub } : {});
        const signature = await (await provider()).request({ method: 'personal_sign', params: [utf8Hex(message), who] });
        return call('POST', '/me/wallet', { address: who, signature, consent: input && input.consent });
      },
      consent: (version) => call('POST', '/me/consent', { consent: version }),
      deal: (id) => call('GET', '/me/deals/' + encodeURIComponent(id)),
      /** The payee agrees to the deal's terms (no gas). */
      async agree(id) {
        const p = await call('POST', '/me/deals/' + encodeURIComponent(id) + '/prepare', { step: 'offer' });
        return call('POST', '/me/deals/' + encodeURIComponent(id) + '/offer', { signature: await signTyped(p.typedData, p.hint) });
      },
      /** The payer pays (no gas). If the wallet is short, the server keeps the signature and pays when the tokens arrive. */
      async pay(id) {
        const p = await call('POST', '/me/deals/' + encodeURIComponent(id) + '/prepare', { step: 'pay' });
        const signature = await signTyped(p.typedData, p.hint);
        return call('POST', '/me/deals/' + encodeURIComponent(id) + '/pay', { validBefore: p.validBefore, signature });
      },
      /** The payer cancels a payment signed ahead: one signature in the wallet voids it on chain (the deal ends; the site makes a new one to pay later). */
      async cancelReservation(id) {
        const p = await call('POST', '/me/deals/' + encodeURIComponent(id) + '/prepare', { step: 'cancel' });
        return call('DELETE', '/me/deals/' + encodeURIComponent(id) + '/reservation', { signature: await signTyped(p.typedData) });
      },
      /** A step on an open deal: deliver (arg: hash of the delivery), release, reject, reclaim, refund, dispute, extend (arg: unix seconds), proposeSplit / acceptSplit (arg: the payee's amount). */
      async act(id, name, arg) {
        const v = await call('GET', '/me/deals/' + encodeURIComponent(id));
        if (!v.chainDealId) throw new EscrowError('not_open', tr('The deal is not open yet'));
        if (!v.actions.includes(name)) throw new EscrowError('not_allowed', tr('This step is not possible now'));
        // the payee acts from the deal's own address (with a receiving key it is not the registered wallet)
        const s = await sdk(v.role === 'payee' ? v.payee : undefined);
        if (name === 'deliver') return s.deliver(v.chainDealId, arg || undefined);
        if (name === 'extend') return s.extend(v.chainDealId, Number(arg));
        if (name === 'proposeSplit' || name === 'acceptSplit') return s[name](v.chainDealId, String(arg));
        if (typeof s[name] !== 'function') throw new EscrowError('bad_request', 'Unknown step: ' + name);
        return s[name](v.chainDealId);
      },
    };
  };

  const MARKET_LABELS = {
    en: {
      status: { awaiting_offer: 'Waiting for the seller to agree', offered: 'Waiting for the payment', reserved: 'Payment reserved', opening: 'Paying…', funded: 'Paid, waiting for delivery', delivered: 'Delivered, under review', closed: 'Finished', expired: 'Expired', cancelled: 'Cancelled' },
      fee: 'Fee (taken from the seller\'s share)', price: 'Price', buyerFee: 'Service fee (paid by the buyer)', payeeReceives: 'You receive', consentTitle: 'Before you use this payment method', consentAll: 'Tick every item', register: 'Register my wallet', registerNote: 'One signature in your wallet. It moves no money.', reconsent: 'Agree to the updated terms',
      offer: 'Agree to these terms', pay: 'Pay', cancelReservation: 'Cancel the reservation', deliver: 'Mark as delivered', release: 'Accept and pay the seller', reject: 'Ask for a revision', reclaim: 'Take the money back (not delivered in time)', refund: 'Refund the buyer in full', dispute: 'Raise an objection', extend: 'Extend the delivery date', proposeSplit: 'Propose a split', acceptSplit: 'Accept the proposed split',
      splitAmount: 'Amount to the seller', extendDays: 'Days to add', reservedUntil: 'Reserved until {at}: the payment is made when the tokens reach your wallet.', deliverBy: 'Deliver by {at}', reviewEnds: 'Review ends {at}: after that the seller is paid.', proposal: 'Proposed: {amount} to the seller.',
      confirm: { release: 'The money goes to the seller. This cannot be undone.', reclaim: 'All the money returns to you. This cannot be undone.', refund: 'All the money returns to the buyer. This cannot be undone.', acceptSplit: 'The money is split as proposed. This cannot be undone.' },
      done: 'Done.', reserved: 'Your wallet is short: the payment is reserved and will be made when the tokens arrive.', noWallet: 'Register a wallet to continue.',
    },
    ja: {
      status: { awaiting_offer: '受け手の同意待ち', offered: '支払い待ち', reserved: '支払いを予約中', opening: '支払っています…', funded: '入金済み・納品待ち', delivered: '納品済み・確認中', closed: '終わりました', expired: '期限切れ', cancelled: '取り消し' },
      fee: '手数料（受け手の受け取りから引かれます）', price: '代金', buyerFee: '依頼者の手数料（代金に上乗せ）', payeeReceives: '受け取る額', consentTitle: 'この払い方を使う前に', consentAll: 'すべてに印を付けてください', register: '財布を登録する', registerNote: '財布で 1 回署名します。お金は動きません。', reconsent: '新しい確認事項に同意する',
      offer: 'この条件に同意する', pay: '支払う', cancelReservation: '予約を取り消す', deliver: '納品した', release: '検収して支払う', reject: '差し戻す', reclaim: '取り戻す（納期までに納品なし）', refund: '全額を返す', dispute: '異議を出す', extend: '納期を延ばす', proposeSplit: '分け方を申し出る', acceptSplit: '申し出を承諾する',
      splitAmount: '受け手へ渡す額', extendDays: '延ばす日数', reservedUntil: '{at} まで予約しています。財布に届いた時点で支払われます。', deliverBy: '納期: {at}', reviewEnds: '確認の期限: {at}（過ぎると受け手に支払われます）', proposal: '申し出: 受け手へ {amount}',
      confirm: { release: 'お金が受け手へ送られます。取り消せません。', reclaim: 'お金が全額あなたへ戻ります。取り消せません。', refund: 'お金が全額、払い手へ戻ります。取り消せません。', acceptSplit: '申し出のとおりに分けます。取り消せません。' },
      done: '受け付けました。', reserved: '残高が足りないため、支払いを予約しました。財布に届いた時点で支払われます。', noWallet: '続けるには財布を登録してください。',
    },
  };

  /** A deal's state and the steps the signed-in user may take, as one box on the page. */
  Yenrail.marketPanel = function (target, opts) {
    const o = opts || {};
    const host = typeof target === 'string' ? document.querySelector(target) : target;
    if (!host) throw new EscrowError('bad_config', 'Target element not found');
    const browserJa = typeof navigator !== 'undefined' && /^ja/i.test(navigator.language || '');
    const lang = o.locale || (Yenrail.locale === 'ja' || browserJa ? 'ja' : 'en');
    const L = Object.assign({}, MARKET_LABELS[lang === 'ja' ? 'ja' : 'en'], o.labels || {});
    const m = o.market || Yenrail.market(o);
    const css = {
      box: 'font:14px/1.6 system-ui,sans-serif;border:1px solid #d0d5dd;border-radius:10px;padding:14px 16px;background:#fff;color:#101828;max-width:420px',
      amount: 'font-size:20px;font-weight:700', muted: 'color:#667085', err: 'color:#b42318;margin-top:8px', ok: 'color:#067647;margin-top:8px',
      btn: 'font:inherit;font-weight:600;border:1px solid #101828;border-radius:8px;padding:8px 14px;background:#101828;color:#fff;cursor:pointer;margin:8px 8px 0 0',
      btn2: 'font:inherit;border:1px solid #d0d5dd;border-radius:8px;padding:8px 14px;background:#fff;color:#101828;cursor:pointer;margin:8px 8px 0 0',
      input: 'font:inherit;border:1px solid #d0d5dd;border-radius:6px;padding:4px 8px;width:9em;margin-right:6px',
    };
    const el = (tag, style, text) => {
      const n = document.createElement(tag);
      if (style) n.style.cssText = style;
      if (text != null) n.textContent = text;
      return n;
    };
    const fmt = (v) => {
      const [i, f] = String(v).split('.');
      return i.replace(/\B(?=(\d{3})+(?!\d))/g, ',') + (f && /[1-9]/.test(f) ? '.' + f.replace(/0+$/, '') : '');
    };
    const when = (isoText) => new Date(isoText).toLocaleString(lang === 'ja' ? 'ja-JP' : 'en-US', { dateStyle: 'medium', timeStyle: 'short' });
    const box = el('div', css.box);
    host.replaceChildren(box);
    let busy = false;
    let note = null;
    let timer = null;
    const DANGER = ['release', 'reclaim', 'refund', 'acceptSplit'];

    async function run(fn, after) {
      if (busy) return;
      busy = true;
      note = null;
      try {
        const r = await fn();
        note = { ok: true, text: after ? after(r) : L.done };
        if (o.onChange) o.onChange(r);
      } catch (e) {
        note = { ok: false, text: e.message };
      } finally {
        busy = false;
        await render();
      }
    }

    async function render() {
      let me;
      let v;
      try {
        me = await m.me();
        v = me.wallet && me.consentCurrent && o.dealId ? await m.deal(o.dealId) : null;
      } catch (e) {
        box.replaceChildren(el('div', css.err, e.message));
        return;
      }
      const kids = [];
      if (!me.wallet || !me.consentCurrent) {
        const c = me.consent;
        const checks = [];
        if (c && c.items && c.items.length) {
          kids.push(el('div', 'font-weight:600', L.consentTitle));
          for (const item of c.items) {
            const row = el('label', 'display:flex;gap:8px;align-items:flex-start;margin-top:6px');
            const cb = el('input');
            cb.type = 'checkbox';
            checks.push(cb);
            row.append(cb, el('span', '', item));
            kids.push(row);
          }
        }
        const b = el('button', css.btn, me.wallet ? L.reconsent : L.register);
        b.type = 'button';
        b.dataset.action = me.wallet ? 'consent' : 'register';
        b.disabled = busy;
        b.addEventListener('click', () => {
          if (checks.some((x) => !x.checked)) {
            note = { ok: false, text: L.consentAll };
            return render();
          }
          run(() => (me.wallet ? m.consent(c && c.version) : m.registerWallet({ consent: c && c.version })));
        });
        kids.push(b);
        if (!me.wallet) kids.push(el('div', css.muted, L.registerNote));
      } else if (v) {
        kids.push(el('div', css.amount, fmt(v.amount) + ' ' + v.currency));
        kids.push(el('div', css.muted, L.status[v.status] || v.status));
        // the payer pays price + buyerFee; the payee's side of the fee (sellerFee) comes out of what the payee receives
        if (Number(v.buyerFee) > 0) {
          kids.push(el('div', css.muted, L.price + ': ' + fmt(v.price) + ' ' + v.currency));
          kids.push(el('div', css.muted, L.buyerFee + ': ' + fmt(v.buyerFee) + ' ' + v.currency));
        }
        const sellerFee = v.sellerFee != null ? v.sellerFee : v.fee;
        if (Number(sellerFee) > 0) kids.push(el('div', css.muted, L.fee + ': ' + fmt(sellerFee) + ' ' + v.currency));
        if (v.role === 'payee' && v.payeeReceives != null && v.status !== 'closed') kids.push(el('div', css.muted, L.payeeReceives + ': ' + fmt(v.payeeReceives) + ' ' + v.currency));
        if (v.status === 'funded' && v.deliverBy) kids.push(el('div', css.muted, L.deliverBy.replace('{at}', when(v.deliverBy))));
        if (v.status === 'delivered' && v.reviewEndsAt) kids.push(el('div', css.muted, L.reviewEnds.replace('{at}', when(v.reviewEndsAt))));
        if (v.status === 'reserved' && v.reservedUntil) kids.push(el('div', css.muted, L.reservedUntil.replace('{at}', when(v.reservedUntil))));
        if (v.hasProposal && v.splitPayeeAmount != null) kids.push(el('div', css.muted, L.proposal.replace('{amount}', fmt(v.splitPayeeAmount) + ' ' + v.currency)));
        const row = el('div', '');
        for (const a of v.actions) {
          if (a === 'cancel' || a === 'accept') continue; // the direct-open flow; deals here open funded
          const wrap = el('span', '');
          let input = null;
          if (a === 'proposeSplit' || a === 'extend') {
            input = el('input', css.input);
            input.inputMode = 'numeric';
            input.placeholder = a === 'extend' ? L.extendDays : L.splitAmount;
            input.dataset.field = a;
            wrap.append(input);
          }
          const b = el('button', a === 'offer' || a === 'pay' || a === 'release' || a === 'deliver' ? css.btn : css.btn2, L[a] || a);
          b.type = 'button';
          b.dataset.action = a;
          b.disabled = busy;
          b.addEventListener('click', () => {
            if (DANGER.includes(a) && typeof window !== 'undefined' && window.confirm && !window.confirm(L.confirm[a])) return;
            if (a === 'offer') return run(() => m.agree(v.id));
            if (a === 'pay') return run(() => m.pay(v.id), (r) => (r.reserved ? L.reserved : L.done));
            if (a === 'cancelReservation') return run(() => m.cancelReservation(v.id));
            if (a === 'deliver') return run(async () => m.act(v.id, 'deliver', o.deliveryHash ? await o.deliveryHash(v) : undefined));
            if (a === 'extend') return run(() => m.act(v.id, 'extend', Math.floor(new Date(v.deliverBy).getTime() / 1000) + Number(input.value || 0) * 86400));
            if (a === 'proposeSplit') return run(() => m.act(v.id, 'proposeSplit', input.value));
            if (a === 'acceptSplit') return run(() => m.act(v.id, 'acceptSplit', v.splitPayeeAmount));
            return run(() => m.act(v.id, a));
          });
          wrap.append(b);
          row.append(wrap);
        }
        kids.push(row);
      }
      if (note) kids.push(el('div', note.ok ? css.ok : css.err, note.text));
      box.replaceChildren(...kids);
    }
    render();
    if (o.pollMs !== 0) timer = setInterval(() => { if (!busy) render(); }, o.pollMs || 15000);
    return { refresh: render, destroy() { clearInterval(timer); host.replaceChildren(); } };
  };

  /** 'en' (default) or 'ja'. Affects error messages and UI labels. */
  Yenrail.locale = 'en';
  Yenrail.EscrowError = EscrowError;
  Yenrail.refOf = refOf;
  // Known tokens (chain id -> symbol -> config). Only entries whose EIP-712 name and version were checked against the chain are listed.
  //   Yenrail(Object.assign({ contract, rpcUrl }, Yenrail.token(137, 'USDC')))
  const USDC = (address) => ({ token: address, tokenName: 'USD Coin', tokenVersion: '2', decimals: 6, payMethod: 'eip3009' });
  const JPYC = { token: '0xE7C3D8C9a439feDe00D2600032D5dB0Be71C3c29', tokenName: 'JPY Coin', tokenVersion: '1', decimals: 18, payMethod: 'eip3009' };
  const TOKENS = {
    1: { USDC: USDC('0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48') },
    10: { USDC: USDC('0x0b2C639c533813f4Aa9D7837CAf62653d097Ff85') },
    137: { USDC: USDC('0x3c499c542cEF5E3811e1192ce70d8cC03d5c3359'), JPYC },
    8453: { USDC: USDC('0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913') },
    42161: { USDC: USDC('0xaf88d065e77c8cC2239327C5EDb3A432268e5831') },
    80002: { JPYC },
  };
  Yenrail.TOKENS = TOKENS;
  Yenrail.token = (chainId, symbol) => {
    const t = TOKENS[Number(chainId)] && TOKENS[Number(chainId)][symbol];
    if (!t) throw new EscrowError('bad_config', tr('Unknown token: ') + chainId + ' ' + symbol + tr(' (pass token, tokenName, tokenVersion, decimals and payMethod yourself)'));
    return Object.assign({ chainId: Number(chainId) }, t);
  };
  /**
   * Rows (for example from journal) as CSV text with a header line (RFC 4180, CRLF line ends).
   * Cells that a spreadsheet would run as a formula are prefixed with a quote mark.
   */
  Yenrail.toCsv = (rows, columns) => {
    const cols = columns || ['date', 'kind', 'dealId', 'ref', 'from', 'to', 'amount', 'settled', 'direction', 'reason', 'txHash', 'logIndex', 'blockNumber', 'token'];
    const cell = (v) => {
      let s = v == null ? '' : String(v);
      if (/^[=+@\t\r]/.test(s) || (/^-/.test(s) && !/^-?\d+(\.\d+)?$/.test(s))) s = "'" + s;
      return /[",\r\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
    };
    return [cols.join(',')].concat(rows.map((r) => cols.map((c) => cell(r[c])).join(','))).join('\r\n') + '\r\n';
  };
  Yenrail.hashBytes = hashBytes;
  Yenrail.keccak256 = keccak256;
  Yenrail.httpProvider = httpProvider;
  Yenrail.parseUnits = parseUnits;
  Yenrail.formatUnits = formatUnits;
  Yenrail.ACT = ACT;
  Yenrail._abi = { SEL, TOPIC, ERRORS, DISPUTE_EXTENSION };
  return Yenrail;
});
