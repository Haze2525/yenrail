// Reference relayer: sends users' signed messages on chain and pays the gas, for a fixed set of targets and calls.
// It cannot change a message (the signature would no longer match). What it does is refuse what should not be sent.
//
//   const relay = createRelay({ signer, escrow, token, limits, ledgerPath, sanctions, expectedOffer, wallets });
//   const { txHash } = await relay.send({ to, data }, { userId });
//
// It refuses:
//   - any target or call outside the allowlist
//   - anything not signed by the signed-in user's registered wallet (impersonation, acting on someone else's deal)
//   - a payment whose terms differ from the order on the server (payee, amount, fee, deadlines, order reference)
//   - a party on a sanctions list
//   - anything over the limits: per user per day, open total per user, open total for the whole site
//   - anything that fails simulation
// Sending: one transaction at a time, nonce tracked locally, every decision appended to the ledger file at once.
const fs = require("node:fs");
const { ethers } = require("ethers");

const ESCROW_ABI = [
  "function openWithSignatures(address payer,(address payee,uint256 amount,address feeRecipient,uint256 fee,uint32 deliverWithin,uint32 reviewPeriod,uint32 revisionPeriod,uint8 rejects,bytes32 ref) t,uint256 offerDeadline,bytes offerSig,uint256 validAfter,uint256 validBefore,(uint8 v,bytes32 r,bytes32 s) authSig)",
  "function openWithAllowance(address payer,(address payee,uint256 amount,address feeRecipient,uint256 fee,uint32 deliverWithin,uint32 reviewPeriod,uint32 revisionPeriod,uint8 rejects,bytes32 ref) t,uint256 offerDeadline,bytes offerSig,uint256 payDeadline,bytes paySig)",
  "function actBySig(uint256 id,uint8 act,uint256 arg,address actor,uint256 nonce,uint256 deadline,bytes sig)",
  "function releaseAfterReview(uint256 id)",
  "function pushFees(address recipient)",
  "function pushPayout(address recipient)",
  "function getDeal(uint256 id) view returns ((address payer,address payee,address feeRecipient,uint256 amount,uint256 fee,uint64 deliverBy,uint64 deliveredAt,uint32 reviewPeriod,uint32 revisionPeriod,uint8 rejectsLeft,uint8 status,bool disputed,address splitProposer,uint256 splitPayeeAmount,bytes32 ref,bytes32 deliveryHash))",
  "function actionDigest(uint256 id,uint8 act,uint256 arg,address actor,uint256 nonce,uint256 deadline) view returns (bytes32)",
  "function offerDigest(address payer,(address payee,uint256 amount,address feeRecipient,uint256 fee,uint32 deliverWithin,uint32 reviewPeriod,uint32 revisionPeriod,uint8 rejects,bytes32 ref) t,uint256 offerDeadline) view returns (bytes32)",
];
const TOKEN_ABI = [
  "function cancelAuthorization(address authorizer,bytes32 nonce,uint8 v,bytes32 r,bytes32 s)",
  "function permit(address owner,address spender,uint256 value,uint256 deadline,uint8 v,bytes32 r,bytes32 s)",
  "function transferWithAuthorization(address from,address to,uint256 value,uint256 validAfter,uint256 validBefore,bytes32 nonce,uint8 v,bytes32 r,bytes32 s)",
];
const ACT_NAMES = ["accept", "cancel", "deliver", "release", "reject", "reclaim", "refund", "proposeSplit", "acceptSplit", "extend", "dispute"];

class RelayError extends Error {
  constructor(code, message, cause) {
    super(message);
    this.name = "RelayError";
    this.code = code;
    if (cause) this.cause = cause;
  }
}

const same = (a, b) => !!a && !!b && a.toLowerCase() === b.toLowerCase();
const DAY_MS = 86400000;

/**
 * @param {object} o
  * @param {import('ethers').Signer} o.signer the relayer key (holds gas money only)
  * @param {string} o.escrow the ServiceEscrow contract
  * @param {string} o.token the token
  * @param {(userId:string)=>string|null} o.wallets the signed-in user's registered wallet
 * @param {(userId:string, address:string)=>Promise<boolean>} [o.owns] whether an address is the user's (the wallet, or a receiving address of theirs); default: the wallet only
  * @param {(payerUserId:string, payer:string, terms:object)=>Promise<object|null>} o.expectedOffer the terms your order says this payment must have (null: refuse)
  * @param {(address:string)=>Promise<boolean>} [o.sanctions] true if the address is sanctioned. Combine several lists with anyOf(...)
 * @param {(address:string, role:'payer'|'payee', ctx:object)=>Promise<boolean>} [o.eligible] whether this wallet's owner may use the escrow at all
 *        (identity verified, of age, resident where the token may be used, not suspended). Checked for both parties when a deal opens
  * @param {(userId:string, t:{from:string,to:string,value:bigint,nonce:string})=>Promise<null|{role:'payee'|'fee'}>} [o.expectedTransfer] for direct payments
 *        (no escrow): whether this signed transfer matches an order on your server, and whether it pays the payee or your fee. null: refuse
 * @param {(address:string)=>boolean} [o.redeemTargets] whether an address is an allowed destination for a relayed EIP-3009 transfer (for example the issuer's redemption address)
  * @param {()=>bigint} [o.openTotal] total currently escrowed across the site (from the watcher)
  * @param {(userId:string)=>bigint} [o.userOpenTotal] total this user currently has escrowed as payer
 * @param {object} [o.limits] { perUserPerDay, userOpenMax, globalOpenMax, minRelayerBalance }
  * @param {number} [o.decimals] token decimals (default 18; USDC is 6). Used for the default limits
  * @param {string} [o.ledgerPath] ledger file, one JSON object per line
 */
function createRelay(o) {
  const escrowI = new ethers.Interface(ESCROW_ABI);
  const tokenI = new ethers.Interface(TOKEN_ABI);
  const escrow = new ethers.Contract(o.escrow, ESCROW_ABI, o.signer);
  const provider = o.signer.provider;
  const limits = Object.assign(
    { maxPayerDays: null, perUserPerDay: 30, userOpenMax: ethers.parseUnits("60000", o.decimals ?? 18), globalOpenMax: ethers.parseUnits("300000", o.decimals ?? 18), minRelayerBalance: ethers.parseEther("0.5") },
    o.limits || {},
  );
  const counts = new Map(); // userId -> [timestamps of relayed calls]
  let queue = Promise.resolve();
  let nextNonce = null;
  let me = null;

  const log = (entry) => {
    if (!o.ledgerPath) return;
    fs.appendFileSync(o.ledgerPath, JSON.stringify({ at: new Date().toISOString(), ...entry }, (_, v) => (typeof v === "bigint" ? v.toString() : v)) + "\n");
  };

  async function checkSanctions(addrs) {
    if (!o.sanctions) return;
    for (const a of addrs) {
      let hit;
      try {
        hit = await o.sanctions(a);
      } catch (e) {
        // If screening itself fails, nothing is relayed: an unanswered check is not a pass.
        throw new RelayError("screening_unavailable", "Sanctions screening is unavailable; nothing is relayed until it is back", e);
      }
      if (hit) throw new RelayError("sanctioned", "A party is on a sanctions list");
    }
  }

  /** Decide whether a call may be relayed. Returns a summary for the ledger. */
  async function inspect(tx, ctx) {
    const wallet = ctx.userId != null ? o.wallets(ctx.userId) : null;
    const sel = String(tx.data || "").slice(0, 10).toLowerCase();

    if (same(tx.to, o.escrow)) {
      let parsed;
      try {
        parsed = escrowI.parseTransaction({ data: tx.data });
      } catch (e) {
        throw new RelayError("not_allowed", "This call is not relayed");
      }
      if (!parsed) throw new RelayError("not_allowed", "This call is not relayed");
      const name = parsed.name;

      if (name === "openWithSignatures" || name === "openWithAllowance") {
        const [payer, t] = parsed.args;
        if (!wallet || !same(wallet, payer)) throw new RelayError("not_owner", "The payment is not from the signed-in user's wallet");
        const want = await o.expectedOffer(ctx.userId, payer, t);
        if (!want) throw new RelayError("no_order", "No order matches this payment");
        for (const k of ["payee", "amount", "feeRecipient", "fee", "deliverWithin", "reviewPeriod", "revisionPeriod", "rejects", "ref"]) {
          const a = t[k];
          const b = want[k];
          const eq = typeof a === "string" ? same(a, b) || a === b : BigInt(a) === BigInt(b);
          if (!eq) throw new RelayError("terms_mismatch", "Terms differ from the order (" + k + ")");
        }
        await checkSanctions([payer, t.payee]);
        if (o.eligible) {
          if (!(await o.eligible(payer, "payer", ctx))) throw new RelayError("not_eligible", "The payer may not use this payment method");
          if (!(await o.eligible(t.payee, "payee", ctx))) throw new RelayError("not_eligible", "The payee may not use this payment method");
        }
        // The longest the payer alone can keep the payee waiting after a delivery (see payerDays). Laws that fix a
        // payment deadline after delivery (60 days in Japan's Freelance Act) are met by keeping this under the limit.
        if (limits.maxPayerDays != null && payerDays(t) > limits.maxPayerDays) throw new RelayError("terms_policy", "These terms let the payer delay payment longer than allowed");
        const amount = BigInt(t.amount);
        if (o.userOpenTotal && o.userOpenTotal(ctx.userId) + amount > limits.userOpenMax) throw new RelayError("user_cap", "Over the per-user limit for open deals");
        if (o.openTotal && o.openTotal() + amount > limits.globalOpenMax) throw new RelayError("global_cap", "New payments are paused (site-wide limit reached)");
        return { kind: "open", payer, payee: t.payee, amount };
      }

      if (name === "actBySig") {
        // The contract verifies the signature itself (a call that fails simulation is never sent). Here we check that the named actor is the signed-in user's wallet.
        const [id, act, , signer] = parsed.args;
        const mine = o.owns ? await o.owns(ctx.userId, signer) : !!wallet && same(wallet, signer);
        if (!mine) throw new RelayError("not_owner", "The signature is not from the signed-in user");
        const d = await escrow.getDeal(id);
        if (!same(signer, d.payer) && !same(signer, d.payee)) throw new RelayError("not_party", "Not a party to this deal");
        // Any action can end in a payout to either party, so both are screened. A refused party can still act directly on chain.
        await checkSanctions([d.payer, d.payee]);
        return { kind: "act", id, act: ACT_NAMES[Number(act)], actor: signer };
      }

      if (name === "releaseAfterReview") {
        const d = await escrow.getDeal(parsed.args[0]);
        await checkSanctions([d.payer, d.payee]);
        return { kind: name, arg: String(parsed.args[0]) };
      }
      if (name === "pushFees" || name === "pushPayout") {
        await checkSanctions([parsed.args[0]]);
        return { kind: name, arg: String(parsed.args[0]) };
      }
      throw new RelayError("not_allowed", "This call is not relayed");
    }

    if (same(tx.to, o.token)) {
      let parsed;
      try {
        parsed = tokenI.parseTransaction({ data: tx.data });
      } catch (e) {
        throw new RelayError("not_allowed", "This call is not relayed");
      }
      if (!parsed) throw new RelayError("not_allowed", "This call is not relayed");
      if (parsed.name === "cancelAuthorization") {
        if (!wallet || !same(wallet, parsed.args[0])) throw new RelayError("not_owner", "The cancellation is not from the signed-in user");
        return { kind: "cancelAuthorization" };
      }
      if (parsed.name === "permit") {
        // A permit is relayed only when the spender is this escrow.
        const [owner, spender] = parsed.args;
        if (!wallet || !same(wallet, owner)) throw new RelayError("not_owner", "The approval is not from the signed-in user");
        if (!same(spender, o.escrow)) throw new RelayError("not_allowed", "Approvals for any spender other than the escrow are not relayed");
        return { kind: "permit", owner };
      }
      if (parsed.name === "transferWithAuthorization") {
        const [from, to, value] = parsed.args;
        if (!wallet || !same(wallet, from)) throw new RelayError("not_owner", "The transfer is not from the signed-in user");
        // A direct payment: the user's own signed transfer to the payee of an order, or the order's fee to the platform.
        const direct = o.expectedTransfer ? await o.expectedTransfer(ctx.userId, { from, to, value: BigInt(value), nonce: parsed.args[5] }) : null;
        if (direct) {
          await checkSanctions([from, to]);
          if (o.eligible) {
            if (!(await o.eligible(from, "payer", ctx))) throw new RelayError("not_eligible", "The payer may not use this payment method");
            if (direct.role !== "fee" && !(await o.eligible(to, "payee", ctx))) throw new RelayError("not_eligible", "The payee may not use this payment method");
          }
          return { kind: "direct", role: direct.role, from, to, value };
        }
        if (!o.redeemTargets || !o.redeemTargets(to)) throw new RelayError("not_allowed", "The destination is neither an order's payee nor an allowed redemption address");
        await checkSanctions([from, to]);
        return { kind: "redeem", from, to, value };
      }
      throw new RelayError("not_allowed", "This call is not relayed");
    }
    void sel;
    throw new RelayError("not_allowed", "Calls to this address are not relayed");
  }

  function checkRate(userId) {
    if (userId == null) return;
    const now = Date.now();
    const list = (counts.get(userId) || []).filter((t) => now - t < DAY_MS);
    if (list.length >= limits.perUserPerDay) throw new RelayError("rate_limited", "Daily relay limit reached. You can send the transaction from your own wallet");
    list.push(now);
    counts.set(userId, list);
  }

  /** Relay a call. ctx.userId is the signed-in user (null for automated jobs). */
  async function send(tx, ctx = {}) {
    let summary;
    try {
      summary = await inspect(tx, ctx);
      checkRate(ctx.userId);
    } catch (e) {
      log({ result: "refused", code: e.code || "error", userId: ctx.userId ?? null, to: tx.to, sel: String(tx.data || "").slice(0, 10) });
      throw e;
    }
    const run = queue.then(async () => {
      if (!me) me = await o.signer.getAddress();
      const balance = await provider.getBalance(me);
      if (balance < limits.minRelayerBalance) {
        log({ result: "refused", code: "relayer_low_funds", balance });
        throw new RelayError("relayer_low_funds", "The relayer is out of gas funds. You can send the transaction from your own wallet");
      }
      try {
        await provider.call({ from: me, to: tx.to, data: tx.data });
      } catch (e) {
        log({ result: "reverted_on_check", userId: ctx.userId ?? null, ...summary, data: e.data || null });
        throw new RelayError("would_revert", "The call would revert", e);
      }
      if (nextNonce == null) nextNonce = await provider.getTransactionCount(me, "pending");
      const nonce = nextNonce++;
      let sent;
      try {
        sent = await o.signer.sendTransaction({ to: tx.to, data: tx.data, nonce });
      } catch (e) {
        nextNonce = null; // recount the nonce
        log({ result: "send_failed", userId: ctx.userId ?? null, ...summary, message: e.shortMessage || e.message });
        throw new RelayError("send_failed", "Sending failed", e);
      }
      inflight.set(nonce, { to: tx.to, data: tx.data, hash: sent.hash, sentAt: Date.now(), maxFeePerGas: sent.maxFeePerGas ?? null, maxPriorityFeePerGas: sent.maxPriorityFeePerGas ?? null, gasPrice: sent.gasPrice ?? null, gasLimit: sent.gasLimit ?? null });
      log({ result: "sent", txHash: sent.hash, nonce, userId: ctx.userId ?? null, ...summary });
      return sent.hash;
    });
    queue = run.catch(() => {});
    return { txHash: await run };
  }

  // Transactions sent but not yet mined, by nonce. A stuck one (fees too low for the network) holds up every later
  // one, so speedUp() resends the same call with the same nonce and higher fees. Only the fee changes, never the call.
  const inflight = new Map();

  async function forget() {
    const mined = await provider.getTransactionCount(me, "latest");
    for (const n of [...inflight.keys()]) if (n < mined) inflight.delete(n);
    return mined;
  }

  /**
   * Resend transactions pending longer than `minAgeMs` with fees raised by `bump` (at least the network's current
   * fees). Returns what was replaced. Call it from the same timer as the watcher, or when health().stuck is true.
   */
  async function speedUp({ minAgeMs = 180000, bump = 1.25 } = {}) {
    const run = queue.then(async () => {
      if (!me) me = await o.signer.getAddress();
      await forget();
      const fees = await provider.getFeeData();
      const up = (prev, now) => {
        const raised = prev != null ? (BigInt(prev) * BigInt(Math.round(bump * 1000))) / 1000n + 1n : 0n;
        return now != null && BigInt(now) > raised ? BigInt(now) : raised;
      };
      const replaced = [];
      for (const [nonce, t] of [...inflight.entries()].sort((a, b) => a[0] - b[0])) {
        if (Date.now() - t.sentAt < minAgeMs) continue;
        const fee = t.maxFeePerGas != null
          ? { maxFeePerGas: up(t.maxFeePerGas, fees.maxFeePerGas), maxPriorityFeePerGas: up(t.maxPriorityFeePerGas, fees.maxPriorityFeePerGas) }
          : { gasPrice: up(t.gasPrice, fees.gasPrice) };
        let sent;
        try {
          // Same call, same gas limit: estimating again could run against the pending original and fail.
          sent = await o.signer.sendTransaction({ to: t.to, data: t.data, nonce, ...fee, ...(t.gasLimit != null ? { gasLimit: t.gasLimit } : {}) });
        } catch (e) {
          // Most often the original was mined in the meantime ("nonce too low"): nothing to do.
          log({ result: "replace_failed", nonce, oldTxHash: t.hash, message: e.shortMessage || e.message });
          continue;
        }
        log({ result: "replaced", nonce, oldTxHash: t.hash, txHash: sent.hash, ...fee });
        inflight.set(nonce, { ...t, hash: sent.hash, sentAt: Date.now(), maxFeePerGas: sent.maxFeePerGas ?? null, maxPriorityFeePerGas: sent.maxPriorityFeePerGas ?? null, gasPrice: sent.gasPrice ?? null, gasLimit: sent.gasLimit ?? null });
        replaced.push({ nonce, oldTxHash: t.hash, txHash: sent.hash });
      }
      return replaced;
    });
    queue = run.catch(() => {});
    return run;
  }

  /**
   * Gas balance and the send queue. `pending` counts transactions sent but not mined; `stuck` is true when the
   * oldest of them has waited longer than `stuckAfterMs` (default 5 minutes).
   */
  async function health({ stuckAfterMs = 300000 } = {}) {
    if (!me) me = await o.signer.getAddress();
    const [balance, pendingCount] = await Promise.all([provider.getBalance(me), provider.getTransactionCount(me, "pending")]);
    const mined = await forget();
    const oldest = Math.min(...[...inflight.values()].map((t) => t.sentAt), Infinity);
    const oldestPendingMs = Number.isFinite(oldest) ? Date.now() - oldest : 0;
    return {
      address: me, balance, low: balance < limits.minRelayerBalance,
      pending: Math.max(pendingCount - mined, inflight.size), oldestPendingMs, stuck: oldestPendingMs > stuckAfterMs,
    };
  }

  return { send, inspect, health, speedUp, limits };
}

/**
 * Sanctions screening through the public Chainalysis oracle contract (mostly the US OFAC list).
 * Answers are cached for `ttlMs` only, so an address listed later is caught.
 */
function chainalysisSanctions(provider, address = "0x40C57923924B5c5c5455c48D93317139ADDaC8fb", ttlMs = 3600000) {
  const c = new ethers.Contract(address, ["function isSanctioned(address) view returns (bool)"], provider);
  const cache = new Map();
  return async (a) => {
    const k = a.toLowerCase();
    const hit = cache.get(k);
    if (hit && Date.now() - hit.at < ttlMs) return hit.value;
    const value = await c.isSanctioned(a);
    cache.set(k, { value, at: Date.now() });
    return value;
  };
}

/**
 * Screening against your own list of addresses: an array, or a path to a JSON file holding an array.
 * A file is read again whenever it changes, so the list can be updated without a restart.
 * Use it for lists the oracle does not cover (for example addresses named in your own country's asset-freeze notices).
 */
function addressList(source) {
  let set = new Set();
  let stamp = -1;
  const load = () => {
    if (Array.isArray(source)) {
      if (stamp < 0) set = new Set(source.map((a) => String(a).toLowerCase()));
      stamp = 0;
      return;
    }
    const m = fs.statSync(source).mtimeMs;
    if (m === stamp) return;
    const list = JSON.parse(fs.readFileSync(source, "utf8"));
    if (!Array.isArray(list)) throw new Error("addressList: the file must hold a JSON array of addresses");
    set = new Set(list.map((a) => String(a).toLowerCase()));
    stamp = m;
  };
  return async (a) => {
    load();
    return set.has(String(a).toLowerCase());
  };
}

/** True if any of the checks says so. A check that throws counts as a refusal: screening fails closed. */
function anyOf(...checks) {
  return async (a) => {
    for (const check of checks) if (await check(a)) return true;
    return false;
  };
}

const DISPUTE_EXTENSION = 14 * 86400;
/**
 * The most days the payer alone can keep the payee waiting, counted from the first delivery, if the payer uses
 * every rejection and the dispute at the last moment and the payee redelivers at once:
 *   review period x (rejections + 1) + the dispute extension.
 * Time the payee takes to redeliver is not counted.
 */
function payerDays(t) {
  return (Number(t.reviewPeriod) * (Number(t.rejects) + 1) + DISPUTE_EXTENSION) / 86400;
}

module.exports = { createRelay, chainalysisSanctions, addressList, anyOf, payerDays, RelayError, ESCROW_ABI };
