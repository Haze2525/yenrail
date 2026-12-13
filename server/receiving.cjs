// A new receiving address for every order, from the shop's extended public key (xpub).
//
// Why: on a public chain, a shop that is paid to one address shows every buyer to anyone who learns that address,
// and every buyer learns it when they pay. With a new address per invoice, payment link or subscription, a buyer
// sees only their own payment, and an onlooker cannot list the shop's customers from one address.
//
// What it does not do: hide that a given buyer address paid a given receiving address (the chain is public), or mix
// funds with other people's (nothing here pools money). Sweeping the addresses into one later links them again for
// whoever watches the destination; see docs/PRIVACY.md for when and how.
//
// The server holds only the xpub: it can make addresses but can never move what they receive. The private key stays
// in the shop owner's wallet (scripts/receiving-key.cjs makes the xpub, scripts/sweep.cjs moves the funds).
const crypto = require("node:crypto");
const { ethers } = require("ethers");

/** The branch the receiving addresses come from, under the owner's recovery phrase. Wallet apps do not show it. */
const RECEIVING_PATH = "m/44'/60'/0'/7";
/** Addresses past the last one handed out that are still looked at (an order whose record was lost). */
const GAP = 20;
/** Each use counts in its own range of child indices, so two servers on one xpub never hand out the same address. */
const RANGES = { checkout: 0, subscriptions: 1000000000 };
// Escrow has no range: the payee signs the offer itself, so its address must be one the payee's wallet holds.

class ReceivingError extends Error {
  constructor(message) {
    super(message);
    this.name = "ReceivingError";
    this.code = "bad_config";
  }
}

/** The xpub for a recovery phrase (run on the owner's machine, never on a server). */
function xpubFromPhrase(phrase, password) {
  const node = ethers.HDNodeWallet.fromPhrase(String(phrase).trim(), password || undefined, RECEIVING_PATH);
  return node.neuter().extendedKey;
}

/** The private keys of receiving addresses 0..count-1 of one range (for sweeping, on the owner's machine). */
function receivingWallets(phrase, count, password, range = 0) {
  const node = ethers.HDNodeWallet.fromPhrase(String(phrase).trim(), password || undefined, RECEIVING_PATH);
  return Array.from({ length: count }, (_, i) => node.deriveChild(range + i));
}

/**
 * @param {string} xpub an extended PUBLIC key (an xprv is refused: a server must not hold one)
 * @param {{get:Function,set:Function}} store where the next index is kept (rcv_state[_<range>]_<key fingerprint>), and which
 *        index each customer has (rcv_cust_<range>_<fingerprint>_<HMAC of the customer id with rcv_secret, a random key kept in the store>)
 * @param {number} [range] RANGES.checkout (default) or RANGES.subscriptions
 */
function createReceiving(xpub, store, range = 0) {
  let node;
  try {
    node = ethers.HDNodeWallet.fromExtendedKey(String(xpub));
  } catch (e) {
    throw new ReceivingError("payeeKey must be an extended public key (xpub); scripts/receiving-key.cjs makes one");
  }
  if (node.privateKey) throw new ReceivingError("payeeKey is a private key (xprv). Give the server the xpub only");
  if (!Object.values(RANGES).includes(range)) throw new ReceivingError("unknown receiving range");
  // keyed by the xpub's fingerprint too, so a shop that changes keys keeps each key's counter (formerPayeeKeys)
  const tag = String(node.fingerprint).slice(2);
  const KEY = (range ? `rcv_state_${range}` : "rcv_state") + "_" + tag;
  // the key for customer ids: random, made once per store and kept in it
  let salt = null;
  const secret = async () => {
    if (salt) return salt;
    const had = await store.get("rcv_secret");
    if (had && had.value) return (salt = Buffer.from(had.value, "base64"));
    salt = crypto.randomBytes(32);
    await store.set("rcv_secret", { id: "rcv_secret", value: salt.toString("base64") });
    return salt;
  };
  const cache = new Map();
  const addressAt = (i) => {
    if (!cache.has(i)) cache.set(i, node.deriveChild(range + i).address);
    return cache.get(i);
  };
  let next = null;
  let lock = Promise.resolve();
  const loadNext = async () => {
    if (next == null) {
      const s = await store.get(KEY);
      next = s && Number.isInteger(s.next) && s.next >= 0 ? s.next : 0;
    }
    return next;
  };
  return {
    /**
     * The address of one customer (your own customer id: a member number, a signed-in user's id). The same customer
     * always pays the same address and no other customer pays it, so a customer who looks it up sees only their own
     * payments, and the shop sees each customer's payments together. The id is stored as a hash.
     */
    forCustomer(customer) {
      const c = String(customer == null ? "" : customer);
      if (!c || c.length > 200) return Promise.reject(new ReceivingError("customer must be a non-empty id of 200 characters at most"));
      const run = lock.then(async () => {
        const key = `rcv_cust_${range}_${tag}_${crypto.createHmac("sha256", await secret()).update(c).digest("hex").slice(0, 32)}`;
        const known = await store.get(key);
        if (known && Number.isInteger(known.index)) return { index: known.index, address: addressAt(known.index), customer: true };
        const i = await loadNext();
        next = i + 1;
        await store.set(KEY, { id: KEY, next });
        await store.set(key, { id: key, index: i });
        return { index: i, address: addressAt(i), customer: true };
      });
      lock = run.catch(() => {});
      return run;
    },
    /** A new address, never handed out before (as long as the store keeps rcv_state). */
    take() {
      const run = lock.then(async () => {
        const i = await loadNext();
        next = i + 1;
        await store.set(KEY, { id: KEY, next });
        return { index: i, address: addressAt(i) };
      });
      lock = run.catch(() => {});
      return run;
    },
    addressAt,
    /** Every address handed out, plus GAP more. */
    async known() {
      const n = (await loadNext()) + GAP;
      return Array.from({ length: n }, (_, i) => addressAt(i));
    },
    /** Only the addresses handed out (for balances). */
    async used() {
      const n = await loadNext();
      return Array.from({ length: n }, (_, i) => addressAt(i));
    },
  };
}

module.exports = { createReceiving, xpubFromPhrase, receivingWallets, RECEIVING_PATH, GAP, RANGES, ReceivingError };
