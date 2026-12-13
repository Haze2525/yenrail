// The passkey wallet's logic, without the screen: key from a passkey, what a signature request means, payments
// through a relay, and links. Runs in the browser (global ethers, exposed as WalletCore) and in Node (tests).
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory(require('ethers'));
  else root.WalletCore = factory(root.ethers);
})(typeof self !== 'undefined' ? self : this, function (ethers) {
  'use strict';

  // ───────── The key ─────────
  // A passkey's PRF output (WebAuthn prf extension, the authenticator's hmac-secret) is the same every time for the
  // same passkey and salt, on every device the passkey syncs to. The wallet's key is derived from it, so nothing is
  // stored anywhere: the passkey is the wallet. Another site cannot get the same output (the passkey is bound to
  // this wallet's origin).
  const PRF_SALT = ethers.getBytes(ethers.id('yenrail wallet prf v1'));
  const N = BigInt('0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141'); // secp256k1 order
  function deriveKey(prfOutput) {
    const bytes = new Uint8Array(prfOutput instanceof ArrayBuffer ? prfOutput : prfOutput.buffer ? prfOutput.buffer.slice(prfOutput.byteOffset, prfOutput.byteOffset + prfOutput.byteLength) : prfOutput);
    if (bytes.length < 32) throw new Error('The passkey returned too little key material');
    let h = ethers.keccak256(ethers.concat([ethers.toUtf8Bytes('yenrail wallet key v1'), bytes]));
    while (BigInt(h) === 0n || BigInt(h) >= N) h = ethers.keccak256(h);
    return h;
  }

  // ───────── The shop's receiving key ─────────
  // A shop owner who opens this wallet also has a recovery phrase made from the same key, for the receiving
  // addresses (an address per order): the server gets the xpub, and only this wallet (or the phrase) can move what they
  // hold. The branch and ranges are the ones server/receiving.cjs uses, so the phrase also works with the scripts.
  const RECEIVING_PATH = "m/44'/60'/0'/7";
  const RANGES = { checkout: 0, subscriptions: 1000000000 };
  function shopPhrase(privateKey) {
    const entropy = ethers.getBytes(ethers.keccak256(ethers.concat([ethers.toUtf8Bytes('yenrail shop receiving v1'), ethers.getBytes(privateKey)]))).slice(0, 16);
    return ethers.Mnemonic.fromEntropy(entropy).phrase;
  }
  const shopNode = (privateKey) => ethers.HDNodeWallet.fromPhrase(shopPhrase(privateKey), undefined, RECEIVING_PATH);
  const shopXpub = (privateKey) => shopNode(privateKey).neuter().extendedKey;
  /** The receiving addresses 0..count-1 of a range: [{ index, range, address, wallet }] (the wallet only when asked). */
  function shopAddresses(privateKey, count, range, withKeys) {
    const node = shopNode(privateKey);
    const r = range || 0;
    return Array.from({ length: count }, (_, i) => {
      const w = node.deriveChild(r + i);
      return withKeys ? { index: i, range: r, address: w.address, wallet: w } : { index: i, range: r, address: w.address };
    });
  }

  // ───────── A site's receiving key (an address per deal on a marketplace) ─────────
  // Each site gets its own hardened branch of the receiving key, picked from the site's origin, and only its public
  // half: the site derives a new address for every deal, and two sites cannot tell that their payees are the same
  // person. Only this wallet (or the recovery phrase) can derive the keys.
  const siteIndex = (origin) => Number(BigInt(ethers.id('yenrail site ' + String(origin).toLowerCase())) % 0x80000000n);
  const siteNode = (privateKey, origin) => shopNode(privateKey).deriveChild(0x80000000 + siteIndex(origin));
  const siteXpub = (privateKey, origin) => siteNode(privateKey, origin).neuter().extendedKey;
  /** The site's receiving addresses from..from+count-1: [{ index, address, wallet? }] */
  function siteAddresses(privateKey, origin, count, withKeys, from) {
    const node = siteNode(privateKey, origin);
    const start = from || 0;
    return Array.from({ length: count }, (_, i) => {
      const w = node.deriveChild(start + i);
      return withKeys ? { index: start + i, address: w.address, wallet: w } : { index: start + i, address: w.address };
    });
  }

  // ───────── Signatures ─────────
  const AUTH_FIELDS = [
    { name: 'from', type: 'address' }, { name: 'to', type: 'address' }, { name: 'value', type: 'uint256' },
    { name: 'validAfter', type: 'uint256' }, { name: 'validBefore', type: 'uint256' }, { name: 'nonce', type: 'bytes32' },
  ];
  const TYPES = {
    ReceiveWithAuthorization: AUTH_FIELDS,
    TransferWithAuthorization: AUTH_FIELDS,
    CancelAuthorization: [{ name: 'authorizer', type: 'address' }, { name: 'nonce', type: 'bytes32' }],
  };
  // Subscriptions (contracts/Subscriptions.sol): the mandate, the permit for it, and a cancellation
  const PLAN_FIELDS = [
    { name: 'token', type: 'address' }, { name: 'payer', type: 'address' }, { name: 'payee', type: 'address' }, { name: 'amount', type: 'uint256' },
    { name: 'feeRecipient', type: 'address' }, { name: 'fee', type: 'uint256' }, { name: 'start', type: 'uint64' }, { name: 'interval', type: 'uint32' },
    { name: 'grace', type: 'uint32' }, { name: 'periods', type: 'uint32' }, { name: 'ref', type: 'bytes32' }, { name: 'canceller', type: 'address' },
  ];
  const SUB_TYPES = {
    Mandate: { Mandate: [{ name: 'plan', type: 'Plan' }, { name: 'deadline', type: 'uint256' }], Plan: PLAN_FIELDS },
    Permit: { Permit: [{ name: 'owner', type: 'address' }, { name: 'spender', type: 'address' }, { name: 'value', type: 'uint256' }, { name: 'nonce', type: 'uint256' }, { name: 'deadline', type: 'uint256' }] },
    Cancel: { Cancel: [{ name: 'id', type: 'bytes32' }, { name: 'deadline', type: 'uint256' }] },
  };
  // ServiceEscrow (contracts/ServiceEscrow.sol): the payee's offer and either party's action
  const TERMS_FIELDS = [
    { name: 'payee', type: 'address' }, { name: 'amount', type: 'uint256' }, { name: 'feeRecipient', type: 'address' }, { name: 'fee', type: 'uint256' },
    { name: 'deliverWithin', type: 'uint32' }, { name: 'reviewPeriod', type: 'uint32' }, { name: 'revisionPeriod', type: 'uint32' }, { name: 'rejects', type: 'uint8' }, { name: 'ref', type: 'bytes32' },
  ];
  const ESCROW_TYPES = {
    Offer: { Offer: [{ name: 'payer', type: 'address' }, { name: 'terms', type: 'Terms' }, { name: 'offerDeadline', type: 'uint256' }], Terms: TERMS_FIELDS },
    Action: { Action: [{ name: 'id', type: 'uint256' }, { name: 'act', type: 'uint8' }, { name: 'arg', type: 'uint256' }, { name: 'actor', type: 'address' }, { name: 'nonce', type: 'uint256' }, { name: 'deadline', type: 'uint256' }] },
  };
  /** ServiceEscrow's Act enum, in order */
  const ESCROW_ACTS = ['accept', 'cancel', 'deliver', 'release', 'reject', 'reclaim', 'refund', 'proposeSplit', 'acceptSplit', 'extend', 'dispute'];
  const escrowDomain = (chainId, contract) => ({ name: 'ServiceEscrow', version: '1', chainId: Number(chainId), verifyingContract: contract });
  const sameFields = (a, b) => Array.isArray(a) && JSON.stringify(a.map((f) => [f.name, f.type])) === JSON.stringify(b.map((f) => [f.name, f.type]));
  const same = (a, b) => !!a && !!b && String(a).toLowerCase() === String(b).toLowerCase();
  /** PaySplitter's nonce: the signature is good only for this payee, reference, fee recipient and fee. */
  const splitNonce = (payee, ref, feeRecipient, fee) =>
    ethers.keccak256(ethers.AbiCoder.defaultAbiCoder().encode(['address', 'bytes32', 'address', 'uint256'], [payee, ref, feeRecipient, BigInt(fee)]));
  const domainOf = (token, chainId) => ({ name: token.name, version: token.version, chainId: Number(chainId), verifyingContract: token.address });

  /** The signature for a PaySplitter payment: total from payer, total - fee to payee, fee to feeRecipient. */
  function splitTyped({ token, chainId, payer, splitter, payee, total, ref, fee, feeRecipient, validBefore }) {
    return {
      domain: domainOf(token, chainId),
      types: { ReceiveWithAuthorization: AUTH_FIELDS },
      primaryType: 'ReceiveWithAuthorization',
      message: { from: payer, to: splitter, value: BigInt(total).toString(), validAfter: '0', validBefore: String(validBefore), nonce: splitNonce(payee, ref, feeRecipient, fee) },
    };
  }
  function cancelTyped({ token, chainId, authorizer, nonce }) {
    return { domain: domainOf(token, chainId), types: { CancelAuthorization: TYPES.CancelAuthorization }, primaryType: 'CancelAuthorization', message: { authorizer, nonce } };
  }
  async function sign(wallet, typed) {
    return wallet.signTypedData(typed.domain, typed.types, typed.message);
  }

  /**
   * What a page's signature request means, for the approval screen. Anything the wallet cannot explain in full is
   * refused, never shown as raw data to approve blindly.
   *   typed: the eth_signTypedData_v4 payload (object or JSON string)
   *   hint: what the page says it is paying ({ kind: 'split', payee, ref, fee, feeRecipient, memo?, ahead? }); checked, not trusted
   *   cfg: { chainId, tokens: [{ address, name, version, symbol, decimals }], splitters: [address] }
   *   me: this wallet's address
   * → { ok: true, kind: 'split'|'transfer', token, total, payee, fee, feeRecipient, validBefore, nonce, to, memo, ahead } or { ok: false, error }
   */
  /** me: this wallet's address. shop(address): true for one of its shop receiving addresses, which may send a plain transfer (a refund, a redemption). */
  function describe(typed, hint, cfg, me, shop) {
    let t = typed;
    try {
      if (typeof t === 'string') t = JSON.parse(t);
    } catch (e) {
      return { ok: false, error: 'malformed' };
    }
    if (!t || typeof t !== 'object' || !t.domain || !t.message) return { ok: false, error: 'malformed' };
    const d = t.domain;
    if (Number(d.chainId) !== Number(cfg.chainId)) return { ok: false, error: 'wrong_chain' };
    if (SUB_TYPES[t.primaryType]) return describeSubscription(t, cfg, me);
    if (ESCROW_TYPES[t.primaryType]) return describeEscrow(t, cfg, me, shop);
    const token = (cfg.tokens || []).find((x) => same(x.address, d.verifyingContract));
    if (!token || d.name !== token.name || String(d.version) !== String(token.version)) return { ok: false, error: 'unknown_token' };
    const kind = t.primaryType;
    if (kind === 'CancelAuthorization') {
      // voids a payment this wallet signed earlier (one paid ahead and not yet used). It moves nothing and can only
      // stop money from leaving, so it is shown plainly; for anyone else's signature it is refused
      if (!sameFields(t.types && t.types.CancelAuthorization, TYPES.CancelAuthorization)) return { ok: false, error: 'unsupported' };
      const m = t.message;
      if (!ethers.isAddress(m.authorizer || '') || !/^0x[0-9a-fA-F]{64}$/.test(m.nonce || '')) return { ok: false, error: 'malformed' };
      if (!same(m.authorizer, me)) return { ok: false, error: 'not_me' };
      return { ok: true, kind: 'void', token, nonce: m.nonce, signTypes: { CancelAuthorization: TYPES.CancelAuthorization } };
    }
    if (kind !== 'ReceiveWithAuthorization' && kind !== 'TransferWithAuthorization') return { ok: false, error: 'unsupported' };
    // The wallet hashes with the standard fields, whatever the page sent; a request with other fields is refused.
    const fields = t.types && t.types[kind];
    if (!Array.isArray(fields) || JSON.stringify(fields.map((f) => [f.name, f.type])) !== JSON.stringify(AUTH_FIELDS.map((f) => [f.name, f.type]))) return { ok: false, error: 'unsupported' };
    const m = t.message;
    let total;
    let validAfter;
    let validBefore;
    try {
      total = BigInt(m.value);
      validAfter = BigInt(m.validAfter);
      validBefore = BigInt(m.validBefore);
      if (!ethers.isAddress(m.from) || !ethers.isAddress(m.to) || !/^0x[0-9a-fA-F]{64}$/.test(m.nonce)) throw new Error();
    } catch (e) {
      return { ok: false, error: 'malformed' };
    }
    const fromShop = !same(m.from, me) && kind === 'TransferWithAuthorization' && !!shop && !!shop(m.from);
    if (!same(m.from, me) && !fromShop) return { ok: false, error: 'not_me' };
    if (total <= 0n) return { ok: false, error: 'malformed' };
    if (validAfter !== 0n) return { ok: false, error: 'unsupported' };
    const base = { token, total, validBefore: Number(validBefore), nonce: m.nonce, from: ethers.getAddress(m.from), to: ethers.getAddress(m.to), memo: hint && typeof hint.memo === 'string' ? hint.memo.slice(0, 200) : '', ahead: !!(hint && hint.ahead) };
    if (kind === 'TransferWithAuthorization') {
      // a plain signed transfer: the recipient is in the message itself
      return Object.assign(base, { ok: true, kind: 'transfer', payee: ethers.getAddress(m.to), fee: 0n, feeRecipient: null, fromShop });
    }
    // a deposit into a ServiceEscrow deal: the nonce is the payee's offer, so the page must show the offer that hashes to it
    if ((cfg.escrows || []).some((e) => same(e, m.to))) {
      if (!same(m.from, me)) return { ok: false, error: 'not_me' };
      const o = hint && hint.kind === 'escrow' ? hint.offer : null;
      const terms = readTerms(o && o.terms);
      if (!o || !terms || !ethers.isAddress(o.payer || '') || !same(o.payer, me)) return { ok: false, error: 'unverified' };
      let digest;
      try {
        digest = ethers.TypedDataEncoder.hash(escrowDomain(cfg.chainId, m.to), ESCROW_TYPES.Offer, { payer: o.payer, terms: terms.message, offerDeadline: BigInt(o.offerDeadline) });
      } catch (e) {
        return { ok: false, error: 'unverified' };
      }
      if (digest.toLowerCase() !== m.nonce.toLowerCase() || terms.amount !== total) return { ok: false, error: 'unverified' };
      return Object.assign(base, { ok: true, kind: 'escrow_pay', escrow: ethers.getAddress(m.to) }, terms.view);
    }
    // receiveWithAuthorization only pays the contract named in "to". This wallet signs it only for the PaySplitter
    // contracts it knows, and only when the page's description of the payment hashes to the signed nonce.
    if (!(cfg.splitters || []).some((s) => same(s, m.to))) return { ok: false, error: 'unknown_contract' };
    if (!hint || hint.kind !== 'split' || !ethers.isAddress(hint.payee || '') || !/^0x[0-9a-fA-F]{64}$/.test(hint.ref || '')) return { ok: false, error: 'unverified' };
    let fee;
    try {
      fee = BigInt(hint.fee || 0);
    } catch (e) {
      return { ok: false, error: 'unverified' };
    }
    const feeRecipient = fee > 0n ? hint.feeRecipient : ethers.ZeroAddress;
    if (fee > 0n && !ethers.isAddress(feeRecipient || '')) return { ok: false, error: 'unverified' };
    if (splitNonce(hint.payee, hint.ref, feeRecipient, fee) !== m.nonce.toLowerCase()) return { ok: false, error: 'unverified' };
    if (fee >= total) return { ok: false, error: 'malformed' };
    return Object.assign(base, { ok: true, kind: 'split', payee: ethers.getAddress(hint.payee), fee, feeRecipient: fee > 0n ? ethers.getAddress(feeRecipient) : null, ref: hint.ref });
  }

  /**
   * A subscription signature, only for the Subscriptions contracts this wallet knows (cfg.subscriptions).
   *   Mandate: amount per period, interval, periods, payee, fee: shown in full.
   *   Permit: an allowance to the Subscriptions contract only. That contract moves tokens only under a mandate the
   *           owner also signed, so the permit alone pays nobody.
   *   Cancel: ends a subscription.
   * → { ok, kind: 'mandate'|'permit'|'cancel', signTypes, ... }
   */
  function describeSubscription(t, cfg, me) {
    const d = t.domain;
    const known = cfg.subscriptions || [];
    const kind = t.primaryType;
    const types = SUB_TYPES[kind];
    for (const [k, f] of Object.entries(types)) if (!t.types || !sameFields(t.types[k], f)) return { ok: false, error: 'unsupported' };
    const m = t.message;
    try {
      if (kind === 'Permit') {
        const token = (cfg.tokens || []).find((x) => same(x.address, d.verifyingContract));
        if (!token || d.name !== token.name || String(d.version) !== String(token.version)) return { ok: false, error: 'unknown_token' };
        if (!same(m.owner, me)) return { ok: false, error: 'not_me' };
        if (!known.some((c) => same(c, m.spender))) return { ok: false, error: 'unknown_contract' };
        return { ok: true, kind: 'permit', signTypes: types, token, total: BigInt(m.value), spender: ethers.getAddress(m.spender), validBefore: Number(BigInt(m.deadline)) };
      }
      if (d.name !== 'Subscriptions' || String(d.version) !== '1' || !known.some((c) => same(c, d.verifyingContract))) return { ok: false, error: 'unknown_contract' };
      if (kind === 'Cancel') {
        if (!/^0x[0-9a-fA-F]{64}$/.test(m.id)) throw new Error();
        return { ok: true, kind: 'cancel', signTypes: types, id: m.id, validBefore: Number(BigInt(m.deadline)) };
      }
      const p = m.plan || {};
      const token = (cfg.tokens || []).find((x) => same(x.address, p.token));
      if (!token) return { ok: false, error: 'unknown_token' };
      if (!same(p.payer, me)) return { ok: false, error: 'not_me' };
      const amount = BigInt(p.amount);
      const fee = BigInt(p.fee);
      if (!ethers.isAddress(p.payee) || amount <= 0n || fee >= amount) throw new Error();
      return {
        ok: true, kind: 'mandate', signTypes: types, token, total: amount, fee, payee: ethers.getAddress(p.payee), feeRecipient: fee > 0n ? ethers.getAddress(p.feeRecipient) : null,
        interval: Number(p.interval), periods: Number(p.periods), start: Number(BigInt(p.start)), grace: Number(p.grace), validBefore: Number(BigInt(m.deadline)),
      };
    } catch (e) {
      return { ok: false, error: 'malformed' };
    }
  }

  function readTerms(t) {
    try {
      if (!t || !ethers.isAddress(t.payee) || !ethers.isAddress(t.feeRecipient) || !/^0x[0-9a-fA-F]{64}$/.test(t.ref)) return null;
      const amount = BigInt(t.amount);
      const fee = BigInt(t.fee);
      const nums = ['deliverWithin', 'reviewPeriod', 'revisionPeriod', 'rejects'].map((k) => Number(BigInt(t[k])));
      if (amount <= 0n || fee < 0n || fee >= amount) return null;
      const message = { payee: t.payee, amount, feeRecipient: t.feeRecipient, fee, deliverWithin: nums[0], reviewPeriod: nums[1], revisionPeriod: nums[2], rejects: nums[3], ref: t.ref };
      return {
        amount, message,
        view: { total: amount, payee: ethers.getAddress(t.payee), fee, feeRecipient: fee > 0n ? ethers.getAddress(t.feeRecipient) : null, deliverWithin: nums[0], reviewPeriod: nums[1], revisionPeriod: nums[2], rejects: nums[3] },
      };
    } catch (e) {
      return null;
    }
  }

  /**
   * A ServiceEscrow signature, only for the escrow contracts this wallet knows (cfg.escrows).
   *   Offer: the payee agrees to the terms (amount, fee, periods). Signed only when this wallet is the payee.
   *   Action: one step in a deal (deliver, release, refund, ...). Signed only when this wallet is the actor.
   * → { ok, kind: 'offer'|'action', signTypes, ... }
   */
  function describeEscrow(t, cfg, me, mine) {
    const isMe = (a) => same(a, me) || (typeof mine === 'function' && mine(a));
    const d = t.domain;
    const kind = t.primaryType;
    const types = ESCROW_TYPES[kind];
    if (d.name !== 'ServiceEscrow' || String(d.version) !== '1' || !(cfg.escrows || []).some((c) => same(c, d.verifyingContract))) return { ok: false, error: 'unknown_contract' };
    for (const [k, f] of Object.entries(types)) if (!t.types || !sameFields(t.types[k], f)) return { ok: false, error: 'unsupported' };
    const m = t.message;
    try {
      if (kind === 'Offer') {
        const terms = readTerms(m.terms);
        if (!terms || !ethers.isAddress(m.payer)) throw new Error();
        if (!isMe(terms.view.payee)) return { ok: false, error: 'not_me' };
        return Object.assign({ ok: true, kind: 'offer', signTypes: types, payer: ethers.getAddress(m.payer), validBefore: Number(BigInt(m.offerDeadline)) }, terms.view);
      }
      const act = ESCROW_ACTS[Number(BigInt(m.act))];
      if (!act || !ethers.isAddress(m.actor)) throw new Error();
      if (!isMe(m.actor)) return { ok: false, error: 'not_me' };
      return { ok: true, kind: 'action', signTypes: types, act, id: BigInt(m.id).toString(), arg: BigInt(m.arg), validBefore: Number(BigInt(m.deadline)) };
    } catch (e) {
      return { ok: false, error: 'malformed' };
    }
  }

  /**
   * A personal_sign request: shown as text, signed only when it is readable text (never a hash or raw bytes, which
   * could be a transaction or another signature in disguise).
   * → { ok: true, text } or { ok: false, error }
   */
  function describeMessage(data) {
    if (typeof data !== 'string' || !data) return { ok: false, error: 'malformed' };
    let text = data;
    if (/^0x([0-9a-fA-F]{2})*$/.test(data)) {
      try {
        text = ethers.toUtf8String(data);
      } catch (e) {
        return { ok: false, error: 'unsupported' };
      }
    }
    if (text.length === 0 || text.length > 2000) return { ok: false, error: 'unsupported' };
    if (/^0x[0-9a-fA-F]{64}$/.test(text.trim())) return { ok: false, error: 'unsupported' };
    // control characters other than line breaks and tabs mean bytes, not text
    if (/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f\ufffd]/.test(text)) return { ok: false, error: 'unsupported' };
    return { ok: true, text };
  }

  // ───────── Links ─────────
  const b64u = {
    enc: (bytes) => btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, ''),
    dec: (s) => Uint8Array.from(atob(s.replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((s.length + 3) % 4)), (c) => c.charCodeAt(0)),
  };
  // A gift link carries a key in the part of the URL after '#', which browsers never send to a server.
  // Whoever opens the link can take what that key holds: it is like handing over cash.
  const giftLink = (base, key) => base.split('#')[0] + '#claim=' + b64u.enc(ethers.getBytes(key));
  /** A link that asks to be paid: anyone who opens it can pay this address this amount, with no shop or server. */
  function payLink(base, { to, amount, memo, id, token }) {
    const q = new URLSearchParams();
    q.set('to', ethers.getAddress(to));
    q.set('amount', String(amount));
    if (memo) q.set('memo', String(memo).slice(0, 120));
    if (id) q.set('id', String(id));
    if (token) q.set('token', token);
    return base.split('#')[0] + '#pay?' + q.toString();
  }
  /** Which screen a URL asks for. */
  function route(hash) {
    const h = String(hash || '').replace(/^#/, '');
    if (h === 'popup') return { name: 'popup' };
    if (h.startsWith('claim=')) {
      try {
        const bytes = b64u.dec(h.slice(6));
        if (bytes.length !== 32) throw new Error();
        const key = ethers.hexlify(bytes);
        if (BigInt(key) === 0n || BigInt(key) >= N) throw new Error();
        return { name: 'claim', key };
      } catch (e) {
        return { name: 'bad_link' };
      }
    }
    if (h.startsWith('pay?')) {
      const q = new URLSearchParams(h.slice(4));
      const to = q.get('to') || '';
      const amount = q.get('amount') || '';
      if (!ethers.isAddress(to) || !/^\d+(\.\d+)?$/.test(amount) || Number(amount) <= 0) return { name: 'bad_link' };
      return { name: 'pay', to: ethers.getAddress(to), amount, memo: (q.get('memo') || '').slice(0, 120), id: (q.get('id') || '').slice(0, 64), token: q.get('token') || null };
    }
    return { name: 'home' };
  }
  /** The reference of the n-th payment from one payer through one pay link (each payment needs its own nonce). */
  const linkRef = (id, n) => ethers.id(n ? `${id}#${n}` : String(id));
  const randomRef = () => ethers.hexlify(ethers.randomBytes(32));

  // ───────── Numbers ─────────
  function fmt(raw, decimals) {
    const s = ethers.formatUnits(BigInt(raw), decimals);
    const [i, f] = s.split('.');
    const frac = (f || '').replace(/0+$/, '').slice(0, 4);
    return i.replace(/\B(?=(\d{3})+(?!\d))/g, ',') + (frac ? '.' + frac : '');
  }

  return { PRF_SALT, deriveKey, RECEIVING_PATH, RANGES, shopPhrase, shopXpub, shopAddresses, siteIndex, siteXpub, siteAddresses, splitNonce, splitTyped, cancelTyped, sign, describe, describeSubscription, describeEscrow, describeMessage, ESCROW_TYPES, ESCROW_ACTS, giftLink, payLink, route, linkRef, randomRef, fmt, b64u, TYPES, SUB_TYPES };
});
