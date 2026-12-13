// Reference watcher: mirrors the contract's events into a store (a JSON file here), runs time-based jobs, and checks books and health.
//
//   const w = createWatcher({ reader, provider, statePath, relay, notify, confirmations, fromBlock });
//   await w.poll();    // read new events (never twice, only up to the confirmed block)
//   await w.tick();    // reminders 3 days and 1 day before a deadline, then settle deals whose review period is over
//   await w.check();   // books, relayer gas balance, lag, token pause -> list of alerts
//
// Rules:
//   - The chain is the source of truth. State can always be rebuilt from events (delete the file, read again, same result).
//   - A deal is settled after the review period only if both reminders reached the payer. Otherwise the watcher waits
//     and raises an alert. The contract's rules do not change: the payee can always settle by themselves.
//   - The state file is written to a temporary name and renamed, so a crash cannot leave it half written.
const fs = require("node:fs");
const { ethers } = require("ethers");

const DAY = 86400;

function createWatcher(o) {
  const confirmations = o.confirmations ?? 0;
  const empty = () => ({ lastBlock: (o.fromBlock ?? 0) - 1, seen: {}, deals: {}, feesOwed: "0", payoutsOwed: "0", notices: {}, released: {} });
  // o.initial / o.save: keep the state somewhere else than a file (server/marketplace.cjs keeps it in its store)
  let st = o.initial ? o.initial : o.save ? empty() : fs.existsSync(o.statePath) ? JSON.parse(fs.readFileSync(o.statePath, "utf8")) : empty();

  const save = async () => {
    if (o.save) return o.save(st);
    const tmp = o.statePath + ".tmp";
    fs.writeFileSync(tmp, JSON.stringify(st, null, 1));
    fs.renameSync(tmp, o.statePath);
  };
  const DEC = o.decimals ?? 18; // token decimals (USDC is 6)
  const wei = (yen) => ethers.parseUnits(String(yen), DEC);

  function apply(e) {
    const key = e.txHash + ":" + e.logIndex;
    if (st.seen[key]) return false;
    st.seen[key] = true;
    const d = st.deals[e.dealId];
    if (e.type === "Opened") {
      st.deals[e.dealId] = { id: e.dealId, ref: e.ref, payer: e.payer, payee: e.payee, amount: e.amount, fee: e.fee, feeRecipient: e.feeRecipient, status: e.bySignatures ? "funded" : "offered", deliverBy: null, reviewEndsAt: null, rejectsLeft: null, history: [] };
    } else if (e.type === "Schedule" && d) {
      d.deliverBy = e.deliverBy;
      d.reviewEndsAt = e.reviewEndsAt;
      d.rejectsLeft = e.rejectsLeft;
    } else if (e.type === "Acted" && d) {
      d.history.push({ act: e.act, actor: e.actor, block: e.blockNumber, tx: e.txHash });
      if (e.act === "accept") d.status = "funded";
      if (e.act === "deliver") d.status = "delivered";
      if (e.act === "reject") d.status = "funded";
      if (e.act === "dispute") d.disputed = true;
    } else if (e.type === "Closed" && d) {
      d.status = "closed";
      d.closed = { toPayee: e.toPayee, toPayer: e.toPayer, fee: e.fee, reason: e.reason, tx: e.txHash };
      st.feesOwed = ethers.formatUnits(wei(st.feesOwed) + wei(e.fee), DEC);
    } else if (e.type === "PayoutDeferred") {
      st.payoutsOwed = ethers.formatUnits(wei(st.payoutsOwed || "0") + wei(e.amount), DEC);
      if (d) (d.deferred = d.deferred || []).push({ to: e.recipient, amount: e.amount });
    } else if (e.type === "PayoutPushed") {
      st.payoutsOwed = ethers.formatUnits(wei(st.payoutsOwed || "0") - wei(e.amount), DEC);
    } else if (e.type === "FeesPushed") {
      st.feesOwed = ethers.formatUnits(wei(st.feesOwed) - wei(e.amount), DEC);
    }
    return true;
  }

  /** Read new events. Returns how many were applied. */
  async function poll() {
    const head = await o.provider.getBlockNumber();
    const to = head - confirmations;
    if (to <= st.lastBlock) return 0;
    const events = await o.reader.events({ fromBlock: st.lastBlock + 1, toBlock: to });
    let n = 0;
    for (const e of events) {
      if (!apply(e)) continue;
      n++;
      // o.onEvent(event, deal): react to each new event once (after it is applied to the state)
      if (o.onEvent) await o.onEvent(e, st.deals[e.dealId] || null);
    }
    st.lastBlock = to;
    st.lagBlocks = head - to;
    await save();
    return n;
  }

  const openDeals = () => Object.values(st.deals).filter((d) => d.status !== "closed");
  const openTotal = () => openDeals().reduce((s, d) => s + wei(d.amount), 0n);
  const userOpenTotal = (wallet) => openDeals().filter((d) => d.payer.toLowerCase() === String(wallet).toLowerCase()).reduce((s, d) => s + wei(d.amount), 0n);

  /** Time-based jobs. */
  async function tick(nowSec) {
    const now = nowSec ?? (await o.provider.getBlock("latest")).timestamp;
    const done = { notices: [], released: [], waiting: [] };
    for (const d of openDeals()) {
      // Reminders: review deadline (to the payer) and delivery deadline (to the payee), 3 days and 1 day before.
      const plan = [];
      if (d.status === "delivered" && d.reviewEndsAt) plan.push(["review", d.reviewEndsAt, "payer"]);
      if (d.status === "funded" && d.deliverBy) plan.push(["deliver", d.deliverBy, "payee"]);
      for (const [kind, at, to] of plan) {
        for (const before of [3, 1]) {
          const id = `${d.id}:${kind}:${at}:${before}`;
          if (st.notices[id] === "sent") continue;
          if (now < at - before * DAY) continue;
          let ok = false;
          try {
            ok = (await o.notify({ dealId: d.id, kind, to, wallet: d[to], dueAt: at, daysBefore: before })) !== false;
          } catch (e) {
            ok = false;
          }
          st.notices[id] = ok ? "sent" : "failed";
          if (ok) done.notices.push(id);
        }
      }
      // Settle after the review period, only when both reminders were delivered.
      if (d.status === "delivered" && d.reviewEndsAt && now >= d.reviewEndsAt && !st.released[d.id]) {
        const told = [3, 1].every((b) => st.notices[`${d.id}:review:${d.reviewEndsAt}:${b}`] === "sent");
        if (!told) {
          done.waiting.push(d.id);
          continue;
        }
        try {
          const { txHash } = await o.relay.send({ to: o.reader.contract, data: releaseData(d.id) }, { userId: null });
          st.released[d.id] = txHash;
          done.released.push(d.id);
        } catch (e) {
          done.waiting.push(d.id + ":" + (e.code || "error"));
        }
      }
    }
    await save();
    return done;
  }

  const RELEASE_SEL = ethers.id("releaseAfterReview(uint256)").slice(0, 10);
  const releaseData = (id) => RELEASE_SEL + BigInt(id).toString(16).padStart(64, "0");

  /** Books and health. Returns a list of alerts (empty means all good). */
  async function check() {
    const alerts = [];
    const rec = await o.reader.reconcile({ fromBlock: o.fromBlock ?? 0 });
    if (!rec.ok) alerts.push({ code: "books_mismatch", detail: `contract balance ${rec.balance}, expected from events ${ethers.formatUnits(wei(rec.openTotal) + wei(rec.feesOwed) + wei(rec.payoutsOwed), DEC)}, difference ${rec.diff}` });
    const mine = ethers.formatUnits(openTotal() + wei(st.feesOwed) + wei(st.payoutsOwed || "0"), DEC);
    if (wei(mine) !== wei(rec.openTotal) + wei(rec.feesOwed) + wei(rec.payoutsOwed)) alerts.push({ code: "state_drift", detail: `watcher state ${mine} differs from the chain; rebuild the state` });
    if (o.relay && o.relay.health) {
      const h = await o.relay.health();
      if (h.low) alerts.push({ code: "relayer_low", detail: `relayer gas balance ${ethers.formatEther(h.balance)}` });
      if (h.stuck) alerts.push({ code: "relayer_stuck", detail: `${h.pending} relayed transaction(s) not mined for ${Math.round(h.oldestPendingMs / 60000)} min; call relay.speedUp()` });
    }
    if ((st.lagBlocks ?? 0) > (o.maxLagBlocks ?? 300)) alerts.push({ code: "lagging", detail: `${st.lagBlocks} blocks behind` });
    if (o.tokenPaused && (await o.tokenPaused())) alerts.push({ code: "token_paused", detail: "the token issuer has paused all transfers" });
    if (wei(st.payoutsOwed || "0") > 0n) alerts.push({ code: "payout_deferred", detail: `deferred payouts ${st.payoutsOwed} (recipient frozen or token paused; call pushPayout once lifted)` });
    const failed = Object.entries(st.notices).filter(([, v]) => v === "failed").map(([k]) => k);
    if (failed.length) alerts.push({ code: "notice_failed", detail: `${failed.length} notice(s) not delivered` });
    return alerts;
  }

  /** Drop the state and read everything again (after corruption or drift). */
  async function rebuild() {
    const notices = st.notices;
    const released = st.released;
    st = empty();
    st.notices = notices;
    st.released = released;
    return poll();
  }

  return { poll, tick, check, rebuild, openTotal, userOpenTotal, get state() { return st; } };
}

module.exports = { createWatcher };
