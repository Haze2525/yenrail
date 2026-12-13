// The event log: every notice the shop is owed, kept in the store until each endpoint has answered.
//
// server/shop-api.cjs signs and sends one webhook; this file makes the sending survive a restart. An event is written
// to the store before the first try, each try is written after it, and what is still owed is picked up again by
// resume() (checkout.watch() calls it). The same log answers GET /v1/events, so a shop that was down for a day reads
// what it missed, and POST /v1/events/:id/resend sends one again.
//
// Records (in the store given):
//   evt_<32 hex>   { id, kind: "event", event, deliveries: [{ url, state, attempts, lastStatus, lastError, lastAt, nextAt }] }
//   evq            { id: "evq", ids: [...] }   events with a delivery still owed (so no list() is needed to find them)
"use strict";
const crypto = require("node:crypto");
const S = require("./shop-api.cjs");

const QUEUE = "evq";
const DEFAULT_RETRY_MS = [10000, 60000, 300000, 1800000, 7200000];

/**
 * @param {object} o
 * @param {{get:Function,set:Function,list?:Function,del?:Function}} o.store
 * @param {{url:string,secret:string,previousSecret?:string|null}[]} [o.endpoints]
 * @param {number[]} [o.retryMs] waits between tries of a failed delivery (default 10 s, 1 min, 5 min, 30 min, 2 h)
 * @param {(url:string)=>Promise<boolean>} [o.guard] asked before every delivery; false refuses it
 * @param {number} [o.timeoutMs] how long an endpoint may take to answer (default 10 s)
 * @param {number} [o.keepDays] events older than this with nothing owed are removed when the store has del() (default 90)
 * @param {(m:string)=>void} [o.log]
 * @param {()=>number} [o.now]
 */
function createEventLog(o) {
  const store = o.store;
  const endpoints = o.endpoints || [];
  const retryMs = o.retryMs || DEFAULT_RETRY_MS;
  const now = o.now || Date.now;
  const log = o.log || ((m) => console.error("[webhooks]", m));
  const keepMs = (o.keepDays == null ? 90 : Number(o.keepDays)) * 86400000;
  const stats = { emitted: 0, delivered: 0, failed: 0, gaveUp: 0 };
  const timers = new Map(); // "<event id>|<url>" -> timer, for the deliveries this process will retry by itself
  const locks = new Map(); // event id -> the last write to its record, so two endpoints never write over each other
  let queueLock = Promise.resolve();

  const withRecord = (id, fn) => {
    const run = (locks.get(id) || Promise.resolve()).then(async () => {
      const rec = await store.get(id);
      if (!rec) return null;
      const out = await fn(rec);
      await store.set(id, rec);
      return out === undefined ? rec : out;
    });
    const tail = run.catch(() => {});
    locks.set(id, tail);
    tail.then(() => locks.get(id) === tail && locks.delete(id));
    return run;
  };
  const editQueue = (fn) => {
    const run = queueLock.then(async () => {
      const q = (await store.get(QUEUE)) || { id: QUEUE, ids: [] };
      const ids = fn(Array.isArray(q.ids) ? q.ids : []);
      if (ids) await store.set(QUEUE, { id: QUEUE, ids });
    });
    queueLock = run.catch(() => {});
    return run;
  };

  async function post(ep, event) {
    const body = JSON.stringify(event);
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), o.timeoutMs || 10000);
    try {
      // a host can refuse an address at the moment of sending (the hosted service: only the public internet)
      if (o.guard && !(await o.guard(ep.url))) throw new Error("refused: the address is not on the public internet");
      const r = await fetch(ep.url, { method: "POST", redirect: "manual", signal: ctl.signal, headers: { "content-type": "application/json", "user-agent": "yenrail-webhooks/1", "yenrail-signature": S.signWebhook(body, ep.previousSecret ? [ep.secret, ep.previousSecret] : ep.secret) }, body });
      if (r.body) r.body.cancel().catch(() => {});
      if (r.status < 200 || r.status > 299) return { url: ep.url, ok: false, status: r.status, error: `HTTP ${r.status}` };
      return { url: ep.url, ok: true, status: r.status };
    } catch (e) {
      return { url: ep.url, ok: false, error: e.name === "AbortError" ? "timeout" : e.message };
    } finally {
      clearTimeout(timer);
    }
  }

  /** One try of one delivery, written to the record, with the next try set if it failed. */
  async function attempt(id, url) {
    timers.delete(id + "|" + url);
    const ep = endpoints.find((e) => e.url === url);
    const rec = await store.get(id);
    const d0 = rec && rec.deliveries.find((d) => d.url === url);
    if (!rec || !d0 || d0.state !== "pending") return null;
    if (!ep) {
      // the endpoint was removed from the shop's settings: nothing more is owed to it
      await withRecord(id, (r) => {
        const d = r.deliveries.find((x) => x.url === url);
        if (d && d.state === "pending") Object.assign(d, { state: "failed", lastError: "endpoint removed", nextAt: null });
      });
      await settle(id);
      return { url, ok: false, error: "endpoint removed" };
    }
    const res = await post(ep, rec.event);
    let wait = null;
    await withRecord(id, (r) => {
      const d = r.deliveries.find((x) => x.url === url);
      if (!d) return;
      d.attempts += 1;
      d.lastAt = now();
      d.lastStatus = res.status ?? null;
      d.lastError = res.ok ? null : res.error;
      if (res.ok) Object.assign(d, { state: "ok", nextAt: null });
      else if (d.attempts <= retryMs.length) {
        wait = retryMs[d.attempts - 1];
        d.nextAt = now() + wait;
      } else Object.assign(d, { state: "failed", nextAt: null });
    });
    if (res.ok) stats.delivered++;
    else stats.failed++;
    if (wait != null) schedule(id, url, wait);
    else {
      if (!res.ok) {
        stats.gaveUp++;
        log(`gave up on ${rec.event.type} ${id} to ${url}: ${res.error}`);
      }
      await settle(id);
    }
    return res;
  }
  function schedule(id, url, wait) {
    const key = id + "|" + url;
    if (timers.has(key)) return;
    const t = setTimeout(() => attempt(id, url).catch((e) => log(`${id}: ${e.message}`)), Math.max(0, wait));
    if (t.unref) t.unref();
    timers.set(key, t);
  }
  /** Take the event off the queue once nothing is owed for it. */
  async function settle(id) {
    const rec = await store.get(id);
    if (rec && rec.deliveries.some((d) => d.state === "pending")) return;
    await editQueue((ids) => (ids.includes(id) ? ids.filter((x) => x !== id) : null));
  }

  const present = (rec) => Object.assign({}, rec.event, {
    deliveries: rec.deliveries.map((d) => ({ url: d.url, status: d.state, attempts: d.attempts, lastStatus: d.lastStatus ?? null, lastError: d.lastError || null, lastAt: d.lastAt ? new Date(d.lastAt).toISOString() : null, nextAt: d.nextAt ? new Date(d.nextAt).toISOString() : null })),
  });

  return {
    count: endpoints.length,
    stats,
    /**
     * Record an event and send it to every endpoint. An id already in the log does nothing (each event is sent once,
     * across restarts too). Resolves after the first try of each endpoint with what each answered.
     */
    async emit(event) {
      if (await store.get(event.id)) return [];
      const rec = { id: event.id, kind: "event", at: now(), event, deliveries: endpoints.map((ep) => ({ url: ep.url, state: "pending", attempts: 0, lastStatus: null, lastError: null, lastAt: null, nextAt: now() })) };
      await store.set(event.id, rec);
      stats.emitted++;
      if (!endpoints.length) return [];
      await editQueue((ids) => (ids.includes(event.id) ? null : [...ids, event.id]));
      return Promise.all(endpoints.map((ep) => attempt(event.id, ep.url)));
    },
    /** After a start: take up every delivery still owed that this process is not already waiting on. */
    async resume() {
      const q = await store.get(QUEUE);
      for (const id of (q && q.ids) || []) {
        const rec = await store.get(id);
        if (!rec) {
          await editQueue((ids) => ids.filter((x) => x !== id));
          continue;
        }
        const owed = rec.deliveries.filter((d) => d.state === "pending");
        if (!owed.length) await settle(id);
        for (const d of owed) schedule(id, d.url, (d.nextAt || 0) - now());
      }
    },
    /** How many events have a delivery still owed. */
    async pending() {
      const q = await store.get(QUEUE);
      return ((q && q.ids) || []).length;
    },
    /** A ping to every endpoint, without retries and without a record; returns what each answered. */
    ping() {
      const event = { object: "event", id: "evt_" + crypto.randomBytes(16).toString("hex"), type: "ping", createdAt: new Date().toISOString(), data: {} };
      return Promise.all(endpoints.map(async (ep) => {
        const r = await post(ep, event);
        return r.ok ? { url: r.url, ok: true, status: r.status } : { url: r.url, ok: false, error: r.error };
      }));
    },
    /** GET /v1/events: newest first. q: type (commas for several), from, to, limit, startingAfter. Needs a store with list(). */
    async list(q = {}) {
      if (!store.list) throw new S.ApiError("not_supported", "The store has no list(): events cannot be listed", 501);
      const types = q.type ? String(q.type).split(",").map((s) => s.trim()).filter(Boolean) : null;
      const from = S.time(q.from, "from");
      const to = S.time(q.to, "to");
      const cut = keepMs > 0 ? now() - keepMs : -Infinity; // past their time: gone from the list at once, from the store at the next prune()
      let recs = (await store.list("evt_")).filter((x) => x && x.kind === "event" && typeof x.id === "string" && x.id.startsWith("evt_") && !(x.at < cut && !x.deliveries.some((d) => d.state === "pending")));
      recs = recs.filter((r) => (!types || types.includes(r.event.type)) && (from == null || r.at >= from) && (to == null || r.at < to));
      recs.sort((a, b) => b.at - a.at || (a.id < b.id ? 1 : -1));
      const limit = q.limit == null || q.limit === "" ? 25 : Number(q.limit);
      if (!Number.isInteger(limit) || limit < 1 || limit > 100) throw new S.ApiError("bad_request", "limit must be a whole number from 1 to 100");
      let start = 0;
      if (q.startingAfter) {
        const i = recs.findIndex((r) => r.id === String(q.startingAfter));
        if (i < 0) throw new S.ApiError("bad_cursor", "startingAfter is not in this list; start again from the top");
        start = i + 1;
      }
      const pageOf = recs.slice(start, start + limit);
      const hasMore = start + limit < recs.length;
      return { object: "list", data: pageOf.map(present), hasMore, next: hasMore ? pageOf[pageOf.length - 1].id : null, total: recs.length };
    },
    async get(id) {
      const rec = typeof id === "string" && /^evt_[0-9a-f]{32}$/.test(id) ? await store.get(id) : null;
      if (!rec || rec.kind !== "event") throw new S.ApiError("not_found", "No such event", 404);
      return present(rec);
    },
    /** Send one event again to every endpoint the shop has now (a new try count; the id stays the same). */
    async resend(id) {
      const rec = typeof id === "string" && /^evt_[0-9a-f]{32}$/.test(id) ? await store.get(id) : null;
      if (!rec || rec.kind !== "event") throw new S.ApiError("not_found", "No such event", 404);
      await withRecord(id, (r) => {
        r.deliveries = endpoints.map((ep) => ({ url: ep.url, state: "pending", attempts: 0, lastStatus: null, lastError: null, lastAt: null, nextAt: now() }));
      });
      if (endpoints.length) await editQueue((ids) => (ids.includes(id) ? null : [...ids, id]));
      await Promise.all(endpoints.map((ep) => attempt(id, ep.url)));
      return present(await store.get(id));
    },
    /** Remove events older than keepDays with nothing owed (checkout.watch() calls this every hour). Needs a store with list() and del(). Returns how many went. */
    async prune() {
      if (!store.del || !store.list || !(keepMs > 0)) return 0;
      const cut = now() - keepMs;
      let n = 0;
      for (const r of await store.list("evt_")) {
        if (!r || r.kind !== "event" || !(r.at < cut) || r.deliveries.some((d) => d.state === "pending")) continue;
        await store.del(r.id);
        n++;
      }
      return n;
    },
    /** Stop this process's retry timers (the deliveries stay owed in the store). */
    stop() {
      for (const t of timers.values()) clearTimeout(t);
      timers.clear();
    },
  };
}

module.exports = { createEventLog, DEFAULT_RETRY_MS };
