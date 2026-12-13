// The hosted service: yenrail run for many shops at once, so a shop needs no server of its own (docs/HOSTED.md).
//
//   const hosted = createHosted({ origin: "https://pay.example", chain, gasWallet, feeRecipient, walletUrl, store, billing });
//   http.createServer(hosted.handler).listen(443); hosted.watch();
//
// People sign in with a passkey (server/webauthn.cjs). Every shop is an account: a personal one (one person, free) or
// an organization (members with roles, invitations, an audit log), which pays per member and month in JPYC, through
// this same checkout, into the operator's wallet. Each account has its own wallet, API keys, webhooks and dashboard;
// the money for a sale goes from the buyer to the shop's wallet in one transaction, as with a self-hosted checkout.
//
// An organization that stops paying keeps taking payments, its API keys and webhooks keep working, and its first owner
// can still sign in and pay. What stops is the team: the other members' access, and new invitations.
const crypto = require("node:crypto");
const dns = require("node:dns").promises;
const fs = require("node:fs");
const net = require("node:net");
const path = require("node:path");
const { ethers } = require("ethers");
const { createCheckout, CheckoutError } = require("./checkout.cjs");
const { createReceiving } = require("./receiving.cjs");
const { createLimiter } = require("./limit.cjs");
const W = require("./webauthn.cjs");
const S = require("./shop-api.cjs");
const { memoryKv, scoped } = require("./kv.cjs");

const DAY = 86400000;
const MONTH = 30 * DAY; // a month of a plan is 30 days, so a price per month is exact
const ROLES = ["owner", "admin", "viewer"];
const REAUTH_MS = 5 * 60000;
const SESSION_MS = 30 * DAY;
const INVITE_MS = 7 * DAY;
const COOKIE = "yr_session";

class HostedError extends Error {
  constructor(code, message, status) {
    super(message);
    this.name = "HostedError";
    this.code = code;
    this.status = status || 400;
  }
}
const err = (code, message, status) => new HostedError(code, message, status);
const sha = (s) => crypto.createHash("sha256").update(String(s)).digest("hex");
const rand = (n) => crypto.randomBytes(n).toString("base64url");
const rid = (prefix) => prefix + crypto.randomBytes(12).toString("hex");
const text = (v, max, what) => {
  const s = String(v == null ? "" : v).replace(/[\u0000-\u001f\u007f]/g, "").trim();
  if (!s) throw err("bad_request", `${what} is required`);
  return s.slice(0, max);
};

/** Is this address one a webhook must not reach (this machine, the private network, link-local, cloud metadata)? */
function privateIp(ip) {
  if (net.isIPv4(ip)) {
    const [a, b] = ip.split(".").map(Number);
    return a === 0 || a === 10 || a === 127 || a >= 224 || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127);
  }
  if (net.isIPv6(ip)) {
    const x = ip.toLowerCase();
    if (x.startsWith("::ffff:")) return privateIp(x.slice(7));
    return x === "::" || x === "::1" || /^f[cd]/.test(x) || /^fe[89ab]/.test(x) || x.startsWith("ff");
  }
  return true;
}
async function publicHost(hostname) {
  const host = hostname.replace(/^\[|\]$/g, "").toLowerCase();
  if (host === "localhost" || /\.(localhost|local|internal|home|lan)$/.test(host)) return false;
  if (net.isIP(host)) return !privateIp(host);
  const addrs = await dns.lookup(host, { all: true }).catch(() => []);
  return addrs.length > 0 && addrs.every((a) => !privateIp(a.address));
}

/**
 * @param {object} o
 * @param {string} o.origin where the console is served ("https://pay.example"); passkeys belong to its domain
 * @param {string} [o.rpId] the passkeys' domain (default: the origin's host name)
 * @param {string} [o.rpName] shown by the browser when a passkey is made (default "yenrail")
 * @param {object} o.chain { provider | rpcUrl, chainId, token, tokenName, tokenVersion, decimals, symbol, splitter, explorer, confirmations, historyBlocks, fromBlock }
 * @param {import('ethers').Signer} o.gasWallet sends every payment (buyers pay no gas); the fee pays for it
 * @param {string} [o.fee] per payment, out of what the shop receives (default "1")
 * @param {string} o.feeRecipient the operator's wallet for the fee
 * @param {string} [o.walletUrl] the passkey wallet: payment links, and how members pay for their plan
 * @param {object} [o.store] get / set / del / list(prefix) (server/kv.cjs). Default: memory
 * @param {object} o.billing { payee (the operator's wallet), seatPrice per member per 30 days (default "500"), trialDays (14), trialSeats (5), graceDays (7) }
 * @param {boolean} [o.allowPrivateWebhooks] let shops send webhooks to this machine and private networks (a demo on one machine; never in production)
 * @param {()=>number} [o.now] the clock for plans (tests, demos)
 * @param {{perMinute?:number,trustProxy?:boolean}} [o.rateLimit] sign-in and paying attempts a client may make in a minute (default 120; server/limit.cjs)
 */
function createHosted(o) {
  if (!o || !o.origin) throw err("bad_config", "origin is required");
  const origin = new URL(o.origin).origin;
  const rpId = o.rpId || new URL(origin).hostname;
  const rpName = o.rpName || "Yenrail";
  const secure = origin.startsWith("https:");
  const clock = o.now || Date.now;
  const kv = o.store || memoryKv();
  const chain = Object.assign({}, o.chain || {});
  if (!chain.splitter || !ethers.isAddress(chain.splitter)) throw err("bad_config", "chain.splitter must be a deployed PaySplitter");
  if (!o.gasWallet) throw err("bad_config", "gasWallet is required (it sends the payments)");
  if (!ethers.isAddress(o.feeRecipient || "")) throw err("bad_config", "feeRecipient must be an address");
  const decimals = Number(chain.decimals);
  const symbol = chain.symbol || "JPYC";
  const B = Object.assign({ seatPrice: "500", trialDays: 14, trialSeats: 5, graceDays: 7 }, o.billing || {});
  if (!ethers.isAddress(B.payee || "")) throw err("bad_config", "billing.payee must be an address (the operator's wallet)");
  const priceRaw = ethers.parseUnits(String(B.seatPrice), decimals);
  if (priceRaw <= 0n) throw err("bad_config", "billing.seatPrice must be positive");
  const human = (v) => {
    const s = ethers.formatUnits(v, decimals);
    return s.endsWith(".0") ? s.slice(0, -2) : s;
  };
  const chainOpts = {
    provider: chain.provider, rpcUrl: chain.rpcUrl, chainId: chain.chainId, token: chain.token, tokenName: chain.tokenName, tokenVersion: chain.tokenVersion,
    decimals, symbol, explorer: chain.explorer, confirmations: chain.confirmations, historyBlocks: chain.historyBlocks, fromBlock: chain.fromBlock,
  };

  // ───────── Records ─────────
  // u:<user>  c:<credential>  s:<sha(session)>  a:<account>  k:<sha(api key)>  i:<sha(invite)>  l:<account>:<time>  (audit)
  // t:<account>:<id> (the shop's invoices and links)  b:<id> (plan invoices)  p:<account>:<invoice> (what a plan invoice buys)
  const getUser = async (id) => (id ? kv.get("u:" + id) : null);
  const getAccount = async (id) => {
    const a = typeof id === "string" && /^acc_[0-9a-f]{24}$/.test(id) ? await kv.get("a:" + id) : null;
    if (!a) throw err("not_found", "No such account", 404);
    return a;
  };
  const saveAccount = (a) => kv.set("a:" + a.id, a);
  let auditN = 0;
  const audit = async (acc, actor, action, detail) => {
    const at = clock();
    const n = Date.now() * 1000 + (auditN++ % 1000); // orders entries made in the same millisecond
    await kv.set(`l:${acc.id}:${String(at).padStart(15, "0")}-${n}`, { at, n, actor: actor ? { id: actor.id } : null, action, detail: detail || {} }); // ids only: names are looked up when shown
  };

  // ───────── Plans ─────────
  const liveInvites = (acc, now) => (acc.invites || []).filter((i) => i.expiresAt > now);
  const seatsUsed = (acc, now) => acc.members.length + liveInvites(acc, now).length;
  function planState(acc, now = clock()) {
    if (acc.kind !== "org") return { status: "free" };
    const p = acc.plan;
    const grace = p.paidThrough + B.graceDays * DAY;
    if (now < p.paidThrough) return { status: p.trial ? "trial" : "active", until: p.paidThrough, graceUntil: grace };
    if (now < grace) return { status: "grace", until: p.paidThrough, graceUntil: grace };
    return { status: "lapsed", until: p.paidThrough, graceUntil: grace };
  }
  const owners = (acc) => acc.members.filter((m) => m.role === "owner").sort((a, b) => (a.ownerSince ?? a.since) - (b.ownerSince ?? b.since));
  /** The owner who keeps the account when an organization stops paying: the one who has been owner longest. */
  const primaryOwner = (acc) => owners(acc)[0] || null;
  /** What a person may do in an account: { role, lapsed } or null. */
  function accessIn(acc, userId, now = clock()) {
    const m = acc.members.find((x) => x.userId === userId);
    if (!m) return null;
    const lapsed = acc.kind === "org" && planState(acc, now).status === "lapsed" && (primaryOwner(acc) || {}).userId !== userId;
    return { role: m.role, lapsed };
  }
  const can = {
    read: (a) => !!a && !a.lapsed,
    manage: (a) => !!a && !a.lapsed && (a.role === "owner" || a.role === "admin"),
    own: (a) => !!a && !a.lapsed && a.role === "owner",
  };

  /**
   * The price of a plan change, prorated to the millisecond: the new plan from now (from the end of a trial, which is
   * free) minus what is left of the time already paid. months: 1 or 12 to extend, 0 to change seats for the time paid.
   */
  function quote(acc, input, now = clock()) {
    if (acc.kind !== "org") throw err("not_org", "Personal accounts are free; plans are for organizations");
    const seats = Number(input && input.seats);
    const months = Number(input && input.months);
    if (!Number.isInteger(seats) || seats < 1 || seats > 10000) throw err("bad_request", "seats must be a whole number from 1 to 10000");
    if (![0, 1, 12].includes(months)) throw err("bad_request", "months must be 0, 1 or 12");
    const used = seatsUsed(acc, now);
    if (seats < used) throw err("seats_in_use", `${used} seats are in use (members and open invitations); remove some first`, 409);
    const p = acc.plan;
    const paidNow = !p.trial && now < p.paidThrough;
    if (months === 0 && !paidNow) throw err("bad_request", "Nothing is paid yet: choose 1 or 12 months");
    const start = Math.max(now, p.paidThrough);
    const until = months ? start + months * MONTH : p.paidThrough;
    const paidFrom = p.trial ? Math.max(now, p.paidThrough) : now;
    const credit = paidNow ? BigInt(p.seats) * BigInt(p.paidThrough - now) : 0n;
    const seatMs = BigInt(seats) * BigInt(Math.max(0, until - paidFrom)) - credit;
    if (seatMs <= 0n) throw err("nothing_to_pay", "This change costs nothing; it is not needed", 409);
    const exact = (priceRaw * seatMs + BigInt(MONTH) - 1n) / BigInt(MONTH);
    const unit = 10n ** BigInt(decimals);
    const raw = ((exact + unit - 1n) / unit) * unit; // up to a whole unit of the currency (1 JPYC)
    return { seats, months, until, amount: human(raw), currency: symbol, seatMs: seatMs.toString(), planVersion: p.version, credit: human((priceRaw * credit) / BigInt(MONTH)) };
  }

  // ───────── The operator's checkout, for plans ─────────
  // Members pay for their organization's plan here: straight into the operator's wallet (billing.payee), no fee.
  const billing = createCheckout(Object.assign({}, chainOpts, { payee: B.payee, gasWallet: o.gasWallet, store: scoped(kv, "b:"), onPaid: (inv) => applyPlan(inv) }));
  async function applyPlan(inv) {
    const m = /^plan:(acc_[0-9a-f]{24})$/.exec(inv.orderId || "");
    if (!m) return;
    const key = `p:${m[1]}:${inv.id}`;
    const intent = await kv.get(key);
    if (!intent || intent.applied) return;
    const acc = await getAccount(m[1]);
    const p = acc.plan;
    const now = clock();
    let how = "as quoted";
    if (p.version === intent.planVersion) {
      acc.plan = { seats: intent.seats, paidThrough: intent.until, trial: false, version: p.version + 1 };
    } else {
      // the plan changed after this price was given (two payments at once): the seat-time bought goes on top, at the seats there are now
      const seats = Math.max(p.seats, 1);
      acc.plan = { seats: p.seats, paidThrough: Math.max(now, p.paidThrough) + Number(BigInt(intent.seatMs) / BigInt(seats)), trial: false, version: p.version + 1 };
      how = "added to the current plan";
    }
    await saveAccount(acc);
    Object.assign(intent, { applied: true, paidAt: now, txHash: inv.txHash, payer: inv.payer, how });
    await kv.set(key, intent);
    await audit(acc, intent.by ? await getUser(intent.by) : null, "plan.paid", { amount: intent.amount, seats: acc.plan.seats, until: acc.plan.paidThrough, txHash: inv.txHash, how });
  }
  /** Plans paid while the process was down (or between the payment and its record). */
  async function reconcile() {
    for (const intent of await kv.list("p:")) {
      if (intent.applied) continue;
      const inv = await kv.get("b:" + intent.invoiceId);
      if (inv && inv.status === "paid") await applyPlan(inv);
    }
  }

  // ───────── Each shop's checkout ─────────
  const tenants = new Map();
  const limiter = createLimiter(o.rateLimit || {});
  function checkoutFor(acc) {
    const hooksNow = (acc.webhooks || []).map((w) => ({ url: w.url, secret: w.secret, previousSecret: w.previousSecret && w.previousUntil > clock() ? w.previousSecret : null }));
    const sig = JSON.stringify([acc.payee, acc.formerPayees || [], acc.payeeKey || null, acc.formerPayeeKeys || [], hooksNow]);
    let t = tenants.get(acc.id);
    if (!t || t.sig !== sig) {
      const names = { current: acc.name };
      const co = createCheckout(Object.assign({}, chainOpts, {
        payee: acc.payee, formerPayees: acc.formerPayees || [], payeeKey: acc.payeeKey || undefined, formerPayeeKeys: acc.formerPayeeKeys || [], rateLimit: o.rateLimit, gasWallet: o.gasWallet, splitter: chain.splitter, fee: o.fee ?? "1", feeRecipient: o.feeRecipient,
        store: scoped(kv, `t:${acc.id}:`), shopName: () => names.current, walletUrl: o.walletUrl, dashboard: false,
        webhooks: hooksNow, webhookRetryMs: o.webhookRetryMs, webhookGuard,
        access: (req) => req.yenrailAccess || null,
      }));
      t = { sig, co, names };
      tenants.set(acc.id, t);
    }
    t.names.current = acc.name;
    return t.co;
  }

  // ───────── Sessions and passkeys ─────────
  const flows = new Map(); // passkey ceremonies in progress: id -> { kind, challenge, ... }
  function startFlow(f) {
    const now = Date.now();
    for (const [k, v] of flows) if (v.expiresAt < now) flows.delete(k);
    for (const k of flows.keys()) {
      if (flows.size < 5000) break; // over the cap the oldest go first, not all of them
      flows.delete(k);
    }
    const id = rand(18);
    flows.set(id, Object.assign({ challenge: crypto.randomBytes(32), expiresAt: now + 5 * 60000 }, f));
    return id;
  }
  function takeFlow(id, kind) {
    const f = typeof id === "string" ? flows.get(id) : null;
    flows.delete(id);
    if (!f || f.kind !== kind || f.expiresAt < Date.now()) throw err("flow_expired", "That took too long or was already used; start again");
    return f;
  }
  const cookies = (req) => {
    const out = {};
    for (const part of String((req.headers && req.headers.cookie) || "").split(/;\s*/)) {
      const i = part.indexOf("=");
      if (i > 0) out[part.slice(0, i)] = part.slice(i + 1);
    }
    return out;
  };
  const cookieHeader = (value, maxAge) => `${COOKIE}=${value}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${maxAge}${secure ? "; Secure" : ""}`;
  async function startSession(res, user, passkeyId) {
    const token = rand(32);
    const now = clock();
    await kv.set("s:" + sha(token), { id: "s:" + sha(token), userId: user.id, passkey: passkeyId || null, createdAt: now, expiresAt: now + SESSION_MS, authAt: now });
    res.setHeader("set-cookie", cookieHeader(token, SESSION_MS / 1000));
  }
  async function dropSessions(userId) {
    for (const s of await kv.list("s:")) if (s.userId === userId && s.id) await kv.del(s.id);
  }
  /** Forget what has expired: sign-ins, and invitations nobody used. Runs at most every 10 minutes. */
  let sweptAt = 0;
  async function sweep(force) {
    const now = clock();
    if (!force && now - sweptAt < 10 * 60000) return;
    sweptAt = now;
    for (const s of await kv.list("s:")) if (s.id && s.expiresAt < now) await kv.del(s.id);
    // only the token lookups go; the account record is left alone (it is read and written by requests, and expired
    // invitations in it are already ignored)
    for (const acc of await kv.list("a:")) for (const i of acc.invites || []) if (i.expiresAt <= now) await kv.del("i:" + i.hash);
  }
  async function sessionOf(req) {
    const token = cookies(req)[COOKIE];
    if (!token || !/^[A-Za-z0-9_-]{20,100}$/.test(token)) return null;
    const key = "s:" + sha(token);
    const s = await kv.get(key);
    if (!s || s.expiresAt < clock()) return null;
    const user = await getUser(s.userId);
    if (!user) return null;
    if (s.expiresAt - clock() < SESSION_MS / 2) {
      s.expiresAt = clock() + SESSION_MS; // stays signed in while used
      await kv.set(key, s);
    }
    return { key, s, user };
  }
  const passkeyView = (p) => ({ id: p.id, name: p.name, createdAt: p.createdAt, lastUsedAt: p.lastUsedAt || null, backedUp: !!p.backedUp });
  const savedPasskey = (r, name) => ({ id: r.credentialId, publicKey: r.publicKey, alg: r.alg, signCount: r.signCount, backedUp: r.backedUp, name, createdAt: clock(), lastUsedAt: clock() });
  async function checkPasskey(body, flow, user) {
    const credId = body && body.credential && body.credential.id;
    const owner = typeof credId === "string" ? await kv.get("c:" + credId) : null;
    if (!owner) throw err("unknown_passkey", "This passkey is not registered here", 401);
    const u = await getUser(owner.userId);
    if (!u || (user && u.id !== user.id)) throw err("unknown_passkey", "This passkey belongs to someone else", 401);
    const p = u.passkeys.find((x) => x.id === credId);
    if (!p) throw err("unknown_passkey", "This passkey was removed", 401);
    const r = W.verifyAuthentication({ credential: body.credential, challenge: flow.challenge, origin, rpId, saved: p });
    p.signCount = r.signCount;
    p.lastUsedAt = clock();
    await kv.set("u:" + u.id, u);
    return u;
  }

  async function me(user) {
    const now = clock();
    const accounts = [];
    for (const id of user.accounts || []) {
      const acc = await kv.get("a:" + id);
      if (!acc) continue;
      const a = accessIn(acc, user.id, now);
      if (!a) continue;
      accounts.push({ id: acc.id, kind: acc.kind, name: acc.name, role: a.role, lapsed: a.lapsed, plan: planState(acc, now).status });
    }
    accounts.sort((a, b) => (a.kind === b.kind ? a.name.localeCompare(b.name) : a.kind === "personal" ? -1 : 1));
    return { object: "me", user: { id: user.id, name: user.name, createdAt: user.createdAt, passkeys: user.passkeys.map(passkeyView) }, accounts, rpId, walletUrl: o.walletUrl || null, price: { seat: human(priceRaw), currency: symbol, trialDays: B.trialDays, trialSeats: B.trialSeats, graceDays: B.graceDays } };
  }

  async function newAccount(user, kind, name, payee) {
    if (!ethers.isAddress(payee || "")) throw err("bad_request", "The wallet must be an address (0x…)");
    const now = clock();
    const acc = {
      id: rid("acc_"), kind, name: text(name, 60, "name"), payee: ethers.getAddress(payee), formerPayees: [], createdAt: now, createdBy: user.id,
      members: [{ userId: user.id, role: "owner", since: now, ownerSince: now }], invites: [], keys: [], webhooks: [], payeeChangedAt: null, payeeChangedBy: null,
      plan: kind === "org" ? { seats: B.trialSeats, paidThrough: now + B.trialDays * DAY, trial: true, version: 1 } : null,
    };
    await saveAccount(acc);
    user.accounts = [...(user.accounts || []), acc.id];
    await kv.set("u:" + user.id, user);
    await audit(acc, user, "account.created", { kind, payee: acc.payee });
    return acc;
  }

  // ───────── The console's API ─────────
  async function accountView(acc, user) {
    const now = clock();
    const a = accessIn(acc, user.id, now);
    const manage = can.manage(a);
    const own = can.own(a);
    const names = new Map();
    for (const m of acc.members) names.set(m.userId, ((await getUser(m.userId)) || {}).name || "?");
    for (const i of acc.invites || []) if (!names.has(i.by)) names.set(i.by, ((await getUser(i.by)) || {}).name || "?");
    const st = planState(acc, now);
    const out = {
      object: "account", id: acc.id, kind: acc.kind, name: acc.name, payee: acc.payee, formerPayees: acc.formerPayees || [], receiving: acc.payeeKey ? "per_order" : "one_address", payeeKey: manage ? acc.payeeKey || null : null, createdAt: acc.createdAt, now,
      you: { id: user.id, role: a.role, primary: (primaryOwner(acc) || {}).userId === user.id, recentAuth: false },
      members: acc.members.map((m) => ({ userId: m.userId, name: names.get(m.userId), role: m.role, since: m.since, you: m.userId === user.id })),
      plan: acc.kind === "org" ? Object.assign({ seats: acc.plan.seats, used: seatsUsed(acc, now), trial: acc.plan.trial, price: human(priceRaw), currency: symbol }, st) : { status: "free" },
      payeeChange: acc.payeeChangedAt && now - acc.payeeChangedAt < 7 * DAY ? { at: acc.payeeChangedAt, by: ((await getUser(acc.payeeChangedBy)) || {}).name || "?" } : null,
      invites: [], keys: [], webhooks: [], receipts: [], audit: [], billingPayee: B.payee,
    };
    if (manage) {
      out.invites = liveInvites(acc, now).map((i) => ({ id: i.id, role: i.role, createdAt: i.createdAt, expiresAt: i.expiresAt, by: names.get(i.by) }));
      out.keys = (acc.keys || []).map((k) => ({ id: k.id, kind: k.kind, name: k.name, prefix: k.prefix, createdAt: k.createdAt, lastUsedAt: k.lastUsedAt || null }));
      out.webhooks = (acc.webhooks || []).map((w) => ({ id: w.id, url: w.url, createdAt: w.createdAt, rotatedAt: w.rotatedAt || null, previousUntil: w.previousSecret && w.previousUntil > now ? w.previousUntil : null }));
      const nameOf = async (id) => (id ? ((await getUser(id)) || {}).name || null : null); // null: the user deleted themselves
      out.audit = [];
      for (const { n, ...x } of (await kv.list(`l:${acc.id}:`)).sort((x, y) => y.at - x.at || (y.n || 0) - (x.n || 0)).slice(0, 100)) {
        if (x.actor) x.actor = { id: x.actor.id, name: await nameOf(x.actor.id) };
        if (x.detail && x.detail.memberId) x.detail = Object.assign({}, x.detail, { member: await nameOf(x.detail.memberId) });
        out.audit.push(x);
      }
    }
    if (own) out.receipts = (await kv.list(`p:${acc.id}:`)).filter((x) => x.applied).sort((x, y) => y.paidAt - x.paidAt).map((x) => ({ invoiceId: x.invoiceId, amount: x.amount, seats: x.seats, months: x.months, until: x.until, paidAt: x.paidAt, txHash: x.txHash }));
    return out;
  }

  // checked again at every delivery, so a name that later points inside is refused then (not DNS rebinding between this look and the connection)
  const webhookGuard = o.allowPrivateWebhooks ? undefined : async (url) => publicHost(new URL(url).hostname);
  async function checkWebhookUrl(raw) {
    let u;
    try {
      u = new URL(String(raw || ""));
    } catch (e) {
      throw err("bad_request", "The address must be a URL (https://…)");
    }
    if (o.allowPrivateWebhooks) {
      if (u.protocol !== "https:" && u.protocol !== "http:") throw err("bad_request", "The address must start with https:// or http://");
    } else {
      if (u.protocol !== "https:") throw err("bad_request", "The address must start with https://");
      if (!(await publicHost(u.hostname))) throw err("bad_request", "That address is not on the public internet");
    }
    if (u.username || u.password) throw err("bad_request", "No user name or password in the address; check the signature instead");
    return u.toString();
  }

  async function consoleApi(req, res, p, url, send) {
    if (req.headers["x-yenrail-console"] !== "1") throw err("forbidden", "Console requests need the x-yenrail-console header", 403);
    const post = req.method === "POST";
    const body = post ? await readJson(req) : {};
    const ses = await sessionOf(req);
    const user = ses ? ses.user : null;
    const needUser = () => {
      if (!user) throw err("signed_out", "Sign in first", 401);
      return user;
    };

    // passkeys
    if (post && p === "/auth/register/start") {
      const name = text(body.name, 60, "name");
      const handle = crypto.randomBytes(16);
      const flow = startFlow({ kind: "register", handle, name });
      return send(200, { flow, options: W.registrationOptions({ rpId, rpName, userId: handle, userName: name, challenge: flows.get(flow).challenge }) });
    }
    if (post && p === "/auth/register/finish") {
      const f = takeFlow(body.flow, "register");
      const r = W.verifyRegistration({ credential: body.credential, challenge: f.challenge, origin, rpId });
      if (await kv.get("c:" + r.credentialId)) throw err("passkey_taken", "This passkey is already registered");
      const u = { id: rid("usr_"), name: f.name, handle: f.handle.toString("base64url"), createdAt: clock(), passkeys: [savedPasskey(r, text(body.passkeyName || "Passkey", 60, "name"))], accounts: [] };
      await kv.set("u:" + u.id, u);
      await kv.set("c:" + r.credentialId, { userId: u.id });
      await startSession(res, u, r.credentialId);
      return send(200, await me(u));
    }
    if (post && p === "/auth/login/start") {
      const flow = startFlow({ kind: "login" });
      return send(200, { flow, options: W.authenticationOptions({ rpId, challenge: flows.get(flow).challenge }) });
    }
    if (post && p === "/auth/login/finish") {
      const f = takeFlow(body.flow, "login");
      const u = await checkPasskey(body, f, null);
      await startSession(res, u, body.credential && body.credential.id);
      return send(200, await me(u));
    }
    if (post && p === "/auth/logout") {
      if (ses) await kv.del(ses.key);
      res.setHeader("set-cookie", cookieHeader("", 0));
      return send(200, { ok: true });
    }
    if (p === "/auth/me") return send(200, await me(needUser()));
    // sign out everywhere else (a cookie may have been copied)
    if (post && p === "/auth/logout-others") {
      const u = needUser();
      for (const s of await kv.list("s:")) if (s.userId === u.id && s.id && s.id !== ses.key) await kv.del(s.id);
      return send(200, await me(u));
    }
    // Delete yourself: your name, passkeys and sign-ins go. An account you are the last owner of must get another
    // owner first (or stay), so no shop is left without one. The audit log keeps only ids, which then name no one.
    if (post && p === "/auth/delete") {
      const u = needUser();
      if (clock() - ses.s.authAt > REAUTH_MS) throw err("reauth_required", "Confirm with your passkey first", 401);
      const blocking = [];
      const accs = [];
      for (const id of u.accounts || []) {
        const acc = await kv.get("a:" + id);
        if (!acc) continue;
        accs.push(acc);
        const m = acc.members.find((x) => x.userId === u.id);
        if (m && m.role === "owner" && owners(acc).length === 1) blocking.push(acc.name);
      }
      if (blocking.length) throw err("last_owner", "You are the last owner of: " + blocking.join(", ") + ". Make someone else owner first", 409);
      for (const acc of accs) {
        acc.members = acc.members.filter((x) => x.userId !== u.id);
        for (const i of (acc.invites || []).filter((x) => x.by === u.id)) await kv.del("i:" + i.hash);
        acc.invites = (acc.invites || []).filter((i) => i.by !== u.id);
        await saveAccount(acc);
        await audit(acc, u, "member.left", { memberId: u.id });
      }
      for (const pk of u.passkeys) await kv.del("c:" + pk.id);
      await dropSessions(u.id);
      await kv.del("u:" + u.id);
      res.setHeader("set-cookie", cookieHeader("", 0));
      return send(200, { ok: true, deleted: true });
    }
    if (post && p === "/auth/reauth/start") {
      const u = needUser();
      const flow = startFlow({ kind: "reauth", userId: u.id });
      return send(200, { flow, options: W.authenticationOptions({ rpId, challenge: flows.get(flow).challenge, allow: u.passkeys.map((x) => x.id) }) });
    }
    if (post && p === "/auth/reauth/finish") {
      const u = needUser();
      const f = takeFlow(body.flow, "reauth");
      if (f.userId !== u.id) throw err("forbidden", "Not your sign-in", 403);
      await checkPasskey(body, f, u);
      ses.s.authAt = clock();
      await kv.set(ses.key, ses.s);
      return send(200, { ok: true, authAt: ses.s.authAt });
    }
    // A passkey is what "confirm with your passkey" is checked against. Adding or removing one needs that confirmation
    // itself: otherwise a copied cookie could add its holder's own passkey and pass every later check with it.
    const fresh = () => {
      if (clock() - ses.s.authAt > REAUTH_MS) throw err("reauth_required", "Confirm with your passkey first", 401);
    };
    if (post && p === "/auth/passkeys/start") {
      const u = needUser();
      fresh();
      const flow = startFlow({ kind: "add", userId: u.id });
      return send(200, { flow, options: W.registrationOptions({ rpId, rpName, userId: Buffer.from(u.handle, "base64url"), userName: u.name, challenge: flows.get(flow).challenge, exclude: u.passkeys.map((x) => x.id) }) });
    }
    if (post && p === "/auth/passkeys/finish") {
      const u = needUser();
      fresh();
      const f = takeFlow(body.flow, "add");
      if (f.userId !== u.id) throw err("forbidden", "Not your sign-in", 403);
      const r = W.verifyRegistration({ credential: body.credential, challenge: f.challenge, origin, rpId });
      if (await kv.get("c:" + r.credentialId)) throw err("passkey_taken", "This passkey is already registered");
      if (u.passkeys.length >= 20) throw err("too_many", "20 passkeys at most");
      u.passkeys.push(savedPasskey(r, text(body.passkeyName || "Passkey", 60, "name")));
      await kv.set("u:" + u.id, u);
      await kv.set("c:" + r.credentialId, { userId: u.id });
      return send(200, await me(u));
    }
    if (post && p === "/auth/passkeys/remove") {
      const u = needUser();
      fresh();
      if (u.passkeys.length <= 1) throw err("last_passkey", "Add another passkey before removing this one", 409);
      const before = u.passkeys.length;
      u.passkeys = u.passkeys.filter((x) => x.id !== body.id);
      if (u.passkeys.length === before) throw err("not_found", "No such passkey", 404);
      await kv.set("u:" + u.id, u);
      await kv.del("c:" + body.id);
      // a lost or stolen device: its sign-ins end with its passkey
      for (const s of await kv.list("s:")) if (s.userId === u.id && s.passkey === body.id && s.id && s.id !== ses.key) await kv.del(s.id);
      return send(200, await me(u));
    }

    // invitations (the link's holder, signed in)
    if (p === "/invites/info" && req.method === "GET") {
      const ref = await kv.get("i:" + sha(url.searchParams.get("token") || ""));
      if (!ref) return send(200, { valid: false, reason: "unknown" });
      const acc = await kv.get("a:" + ref.accountId);
      const inv = acc && (acc.invites || []).find((i) => i.id === ref.inviteId);
      if (!acc || !inv) return send(200, { valid: false, reason: "unknown" });
      const now = clock();
      const st = planState(acc, now).status;
      const member = user && acc.members.some((m) => m.userId === user.id);
      return send(200, { valid: inv.expiresAt > now && (st === "trial" || st === "active") && !member, reason: member ? "member" : inv.expiresAt <= now ? "expired" : st !== "trial" && st !== "active" ? "plan" : null, account: { id: acc.id, name: acc.name }, role: inv.role });
    }
    if (post && p === "/invites/accept") {
      const u = needUser();
      const ref = await kv.get("i:" + sha(body.token || ""));
      if (!ref) throw err("bad_invite", "This invitation is not valid (used, revoked or mistyped)", 404);
      const acc = await getAccount(ref.accountId);
      const inv = (acc.invites || []).find((i) => i.id === ref.inviteId);
      const now = clock();
      if (!inv) throw err("bad_invite", "This invitation is not valid (used, revoked or mistyped)", 404);
      if (inv.expiresAt <= now) throw err("bad_invite", "This invitation has expired; ask for a new one", 410);
      const st = planState(acc, now).status;
      if (st !== "trial" && st !== "active") throw err("plan_lapsed", "This organization's plan has ended; an owner can renew it", 402);
      if (acc.members.some((m) => m.userId === u.id)) throw err("member", "You are already a member", 409);
      acc.invites = acc.invites.filter((i) => i.id !== inv.id);
      acc.members.push(Object.assign({ userId: u.id, role: inv.role, since: now }, inv.role === "owner" ? { ownerSince: now } : {}));
      await saveAccount(acc);
      await kv.del("i:" + inv.hash);
      u.accounts = [...new Set([...(u.accounts || []), acc.id])];
      await kv.set("u:" + u.id, u);
      await audit(acc, u, "member.joined", { role: inv.role });
      return send(200, await me(u));
    }

    if (post && p === "/console/accounts") {
      const u = needUser();
      const kind = body.kind === "org" ? "org" : "personal";
      if (kind === "personal") {
        for (const id of u.accounts || []) {
          const a = await kv.get("a:" + id);
          if (a && a.kind === "personal" && a.createdBy === u.id) throw err("has_personal", "You already have a personal account", 409);
        }
      }
      const acc = await newAccount(u, kind, body.name, body.payee);
      return send(200, Object.assign(await me(u), { created: acc.id }));
    }

    // the account named by x-yenrail-account
    if (!p.startsWith("/console/")) throw err("not_found", "Not found", 404);
    const u = needUser();
    const acc = await getAccount(String(req.headers["x-yenrail-account"] || ""));
    const a = accessIn(acc, u.id);
    if (!a) throw err("not_found", "No such account", 404);
    if (a.lapsed) throw err("plan_lapsed", "This organization's plan has ended; an owner can renew it", 402);
    const need = (ok, what) => {
      if (!ok) throw err("forbidden", what || "Your role cannot do this", 403);
    };
    const now = clock();

    if (req.method === "GET" && p === "/console/account") {
      const v = await accountView(acc, u);
      v.you.recentAuth = clock() - ses.s.authAt < REAUTH_MS;
      return send(200, v);
    }
    if (post && p === "/console/account/name") {
      need(can.manage(a));
      const before = acc.name;
      acc.name = text(body.name, 60, "name");
      await saveAccount(acc);
      await audit(acc, u, "account.renamed", { from: before, to: acc.name });
      return send(200, await accountView(acc, u));
    }
    if (post && p === "/console/account/payee") {
      need(can.own(a), "Only an owner can change the wallet");
      if (clock() - ses.s.authAt > REAUTH_MS) throw err("reauth_required", "Confirm with your passkey first", 401);
      if (!ethers.isAddress(body.payee || "")) throw err("bad_request", "The wallet must be an address (0x…)");
      const next = ethers.getAddress(body.payee);
      if (next === acc.payee) throw err("bad_request", "That is the wallet already in use");
      acc.formerPayees = [...new Set([...(acc.formerPayees || []), acc.payee])].filter((x) => x !== next).slice(-20);
      const before = acc.payee;
      acc.payee = next;
      acc.payeeChangedAt = now;
      acc.payeeChangedBy = u.id;
      await saveAccount(acc);
      await audit(acc, u, "payee.changed", { from: before, to: next });
      return send(200, await accountView(acc, u));
    }
    // Each seller's own key: an address per order (or per customer) for this account's sales. The account keeps its
    // wallet for anything made before, and earlier keys stay in the lists (formerPayeeKeys).
    if (post && p === "/console/account/payee-key") {
      need(can.own(a), "Only an owner can change the wallet");
      if (clock() - ses.s.authAt > REAUTH_MS) throw err("reauth_required", "Confirm with your passkey first", 401);
      const key = body.payeeKey == null || body.payeeKey === "" ? null : String(body.payeeKey).trim();
      if (key) {
        try {
          createReceiving(key, { get: () => null, set: () => {} });
        } catch (e) {
          throw err("bad_request", e.message);
        }
      }
      if (key === (acc.payeeKey || null)) throw err("bad_request", "That is the key already in use");
      if (acc.payeeKey) acc.formerPayeeKeys = [...new Set([...(acc.formerPayeeKeys || []), acc.payeeKey])].filter((x) => x !== key).slice(-20);
      const before = acc.payeeKey || null;
      acc.payeeKey = key;
      acc.payeeChangedAt = now;
      acc.payeeChangedBy = u.id;
      await saveAccount(acc);
      await audit(acc, u, key ? "payee_key.set" : "payee_key.removed", { from: before ? before.slice(0, 12) + "…" : null, to: key ? key.slice(0, 12) + "…" : null });
      return send(200, await accountView(acc, u));
    }
    if (post && p === "/console/keys") {
      need(can.manage(a));
      if ((acc.keys || []).length >= 25) throw err("too_many", "25 keys at most; revoke one first");
      const kind = body.kind === "read" ? "read" : "full";
      const secret = `yr_${kind === "full" ? "sk" : "rk"}_${rand(24)}`;
      const k = { id: rid("key_"), kind, name: text(body.name || (kind === "full" ? "Server" : "Read only"), 60, "name"), prefix: secret.slice(0, 10), hash: sha(secret), createdAt: now, createdBy: u.id, lastUsedAt: null };
      acc.keys = [...(acc.keys || []), k];
      await saveAccount(acc);
      await kv.set("k:" + k.hash, { accountId: acc.id, keyId: k.id });
      await audit(acc, u, "key.created", { name: k.name, kind, prefix: k.prefix });
      return send(200, { key: { id: k.id, kind, name: k.name, prefix: k.prefix, createdAt: k.createdAt }, secret });
    }
    if (post && p === "/console/keys/revoke") {
      need(can.manage(a));
      const k = (acc.keys || []).find((x) => x.id === body.id);
      if (!k) throw err("not_found", "No such key", 404);
      acc.keys = acc.keys.filter((x) => x.id !== k.id);
      await saveAccount(acc);
      await kv.del("k:" + k.hash);
      await audit(acc, u, "key.revoked", { name: k.name, prefix: k.prefix });
      return send(200, await accountView(acc, u));
    }
    if (post && p === "/console/webhooks") {
      need(can.manage(a));
      if ((acc.webhooks || []).length >= 10) throw err("too_many", "10 endpoints at most");
      const w = { id: rid("whk_"), url: await checkWebhookUrl(body.url), secret: "whsec_" + rand(24), createdAt: now, createdBy: u.id };
      acc.webhooks = [...(acc.webhooks || []), w];
      await saveAccount(acc);
      await audit(acc, u, "webhook.added", { url: w.url });
      return send(200, { webhook: { id: w.id, url: w.url, createdAt: w.createdAt }, secret: w.secret });
    }
    // A new secret for an endpoint (the old one leaked, or it is simply time). For 24 hours every notice is signed with
    // both, so the shop can switch its server over without missing one; then only the new one.
    if (post && p === "/console/webhooks/rotate") {
      need(can.manage(a));
      const w = (acc.webhooks || []).find((x) => x.id === body.id);
      if (!w) throw err("not_found", "No such endpoint", 404);
      const keepOld = body.now !== true; // now: true drops the old secret at once (it is known to have leaked)
      w.previousSecret = keepOld ? w.secret : null;
      w.previousUntil = keepOld ? now + DAY : null;
      w.secret = "whsec_" + rand(24);
      w.rotatedAt = now;
      await saveAccount(acc);
      await audit(acc, u, "webhook.rotated", { url: w.url, overlap: keepOld });
      return send(200, { webhook: { id: w.id, url: w.url }, secret: w.secret, previousUntil: w.previousUntil });
    }
    if (post && p === "/console/webhooks/remove") {
      need(can.manage(a));
      const w = (acc.webhooks || []).find((x) => x.id === body.id);
      if (!w) throw err("not_found", "No such endpoint", 404);
      acc.webhooks = acc.webhooks.filter((x) => x.id !== w.id);
      await saveAccount(acc);
      await audit(acc, u, "webhook.removed", { url: w.url });
      return send(200, await accountView(acc, u));
    }
    if (post && p === "/console/invites") {
      need(can.manage(a));
      if (acc.kind !== "org") throw err("not_org", "A personal account has one member; make an organization to work with others");
      const st = planState(acc, now).status;
      if (st !== "trial" && st !== "active") throw err("plan_lapsed", "Renew the plan to invite people", 402);
      const role = ROLES.includes(body.role) ? body.role : "viewer";
      if (role === "owner") need(can.own(a), "Only an owner can invite an owner");
      if (seatsUsed(acc, now) >= acc.plan.seats) throw err("no_seats", `All ${acc.plan.seats} seats are taken; add seats on the plan page`, 409);
      const token = rand(24);
      const inv = { id: rid("ivt_"), role, by: u.id, createdAt: now, expiresAt: now + INVITE_MS, hash: sha(token) };
      acc.invites = [...liveInvites(acc, now), inv];
      await saveAccount(acc);
      await kv.set("i:" + inv.hash, { accountId: acc.id, inviteId: inv.id });
      await audit(acc, u, "member.invited", { role });
      return send(200, { invite: { id: inv.id, role, createdAt: inv.createdAt, expiresAt: inv.expiresAt }, url: `${origin}/#invite=${token}` });
    }
    if (post && p === "/console/invites/revoke") {
      need(can.manage(a));
      const inv = (acc.invites || []).find((i) => i.id === body.id);
      if (!inv) throw err("not_found", "No such invitation", 404);
      acc.invites = acc.invites.filter((i) => i.id !== inv.id);
      await saveAccount(acc);
      await kv.del("i:" + inv.hash);
      await audit(acc, u, "member.invite_revoked", { role: inv.role });
      return send(200, await accountView(acc, u));
    }
    if (post && p === "/console/members/role") {
      need(can.own(a), "Only an owner can change roles");
      const m = acc.members.find((x) => x.userId === body.userId);
      if (!m) throw err("not_found", "No such member", 404);
      if (!ROLES.includes(body.role)) throw err("bad_request", "role must be owner, admin or viewer");
      if (m.role === "owner" && body.role !== "owner" && owners(acc).length === 1) throw err("last_owner", "An organization needs an owner; make someone else owner first", 409);
      const before = m.role;
      m.role = body.role;
      if (before !== "owner" && m.role === "owner") m.ownerSince = now; // ownership counts from now (see primaryOwner)
      if (m.role !== "owner") delete m.ownerSince;
      await saveAccount(acc);
      await audit(acc, u, "member.role", { memberId: m.userId, from: before, to: m.role });
      return send(200, await accountView(acc, u));
    }
    if (post && p === "/console/members/remove") {
      const m = acc.members.find((x) => x.userId === body.userId);
      if (!m) throw err("not_found", "No such member", 404);
      const self = m.userId === u.id;
      if (!self) need(m.role === "owner" ? can.own(a) : can.manage(a));
      if (m.role === "owner" && owners(acc).length === 1) throw err("last_owner", "An organization needs an owner; make someone else owner first", 409);
      if (acc.kind !== "org") throw err("not_org", "A personal account keeps its owner");
      acc.members = acc.members.filter((x) => x.userId !== m.userId);
      await saveAccount(acc);
      const gone = await getUser(m.userId);
      if (gone) {
        gone.accounts = (gone.accounts || []).filter((x) => x !== acc.id);
        await kv.set("u:" + gone.id, gone);
      }
      await audit(acc, u, self ? "member.left" : "member.removed", { memberId: m.userId, role: m.role });
      return send(200, self ? await me(u) : await accountView(acc, u));
    }
    if (post && p === "/console/billing/quote") {
      need(can.own(a), "Only an owner can change the plan");
      return send(200, quote(acc, body, now));
    }
    if (post && p === "/console/billing/checkout") {
      need(can.own(a), "Only an owner can change the plan");
      const q = quote(acc, body, now);
      // what the buyer's wallet shows: in the console's language (body.lang "ja" or English)
      const ja = body.lang === "ja";
      const label = ja ? `${acc.name}: ${q.seats} 席` + (q.months ? `・${q.months * 30} 日` : "") : `${acc.name}: ${q.seats} seats` + (q.months ? `, ${q.months * 30} days` : "");
      const inv = await billing.createInvoice({ amount: q.amount, orderId: "plan:" + acc.id, memo: label, expiresInMinutes: 60 });
      await kv.set(`p:${acc.id}:${inv.id}`, { invoiceId: inv.id, accountId: acc.id, seats: q.seats, months: q.months, until: q.until, seatMs: q.seatMs, planVersion: q.planVersion, amount: q.amount, by: u.id, createdAt: now, applied: false });
      await audit(acc, u, "plan.checkout", { amount: q.amount, seats: q.seats, months: q.months });
      return send(200, Object.assign({ invoiceId: inv.id, endpoint: "/billing/pay", walletUrl: o.walletUrl || null }, q));
    }
    throw err("not_found", "Not found", 404);
  }

  // ───────── HTTP ─────────
  const readJson = (req) =>
    new Promise((resolve, reject) => {
      let raw = "";
      req.on("data", (c) => {
        raw += c;
        if (raw.length > 20000) {
          reject(err("too_large", "Request too large", 413));
          req.destroy();
        }
      });
      req.on("end", () => {
        try {
          resolve(raw ? JSON.parse(raw) : {});
        } catch (e) {
          reject(err("bad_json", "Malformed JSON"));
        }
      });
      req.on("error", reject);
    });

  const file = (rel) => fs.readFileSync(path.join(__dirname, "..", rel), "utf8");
  // the console: the dashboard template with the console added (console/console.js), read on every load
  function consolePage(nonce) {
    const script = (s) => `<script nonce="${nonce}">\n${s}\n</script>`;
    return file("dashboard/index.html")
      .replace("</style>", () => `</style>\n<style nonce="${nonce}">\n${file("console/console.css")}\n</style>`)
      .replace("<!--app-->", () => `<script nonce="${nonce}" src="/static/yenrail.js"></script>\n${script(file("console/console.js"))}\n${script(file("dashboard/app.js"))}`)
      .split("__NONCE__").join(nonce);
  }

  const keyTouch = new Map(); // last-used times are written at most once a minute per key
  async function v1(req, res, p) {
    const m = String(req.headers.authorization || "").match(/^Bearer (.+)$/);
    let acc;
    let access;
    if (m) {
      const ref = await kv.get("k:" + sha(m[1]));
      if (!ref) throw err("unauthorized", "Wrong or revoked key (Authorization: Bearer <key>)", 401);
      acc = await getAccount(ref.accountId);
      const k = (acc.keys || []).find((x) => x.id === ref.keyId);
      if (!k) throw err("unauthorized", "Wrong or revoked key (Authorization: Bearer <key>)", 401);
      access = k.kind;
      if (Date.now() - (keyTouch.get(k.id) || 0) > 60000) {
        keyTouch.set(k.id, Date.now());
        k.lastUsedAt = clock();
        await saveAccount(acc);
      }
    } else {
      // the console's own dashboard: the session cookie, the account in a header, and the console header against other sites
      if (req.headers["x-yenrail-console"] !== "1") throw err("unauthorized", "Wrong or missing key (Authorization: Bearer <key>)", 401);
      const ses = await sessionOf(req);
      if (!ses) throw err("unauthorized", "Sign in first", 401);
      acc = await getAccount(String(req.headers["x-yenrail-account"] || ""));
      const a = accessIn(acc, ses.user.id);
      if (!a) throw err("not_found", "No such account", 404);
      if (a.lapsed) throw err("plan_lapsed", "This organization's plan has ended; an owner can renew it", 402);
      access = a.role === "viewer" ? "read" : "full";
    }
    req.yenrailAccess = access;
    return checkoutFor(acc).handler(req, res);
  }

  const BUYER = /^\/(invoice\/[^/]+|submit|reserve|confirm)$/;
  async function handler(req, res) {
    const send = (status, body) => {
      res.statusCode = status;
      res.setHeader("content-type", "application/json; charset=utf-8");
      res.setHeader("cache-control", "no-store");
      res.setHeader("x-content-type-options", "nosniff");
      res.end(JSON.stringify(body));
    };
    try {
      const url = new URL(req.url || "/", origin);
      sweep().catch((e) => console.error("[hosted] sweep", e));
      const p = url.pathname;
      if (req.method === "GET" && (p === "/" || p === "/index.html")) {
        const nonce = crypto.randomBytes(16).toString("base64");
        res.statusCode = 200;
        res.setHeader("content-type", "text/html; charset=utf-8");
        res.setHeader("cache-control", "no-store");
        res.setHeader("content-security-policy", `default-src 'none'; script-src 'nonce-${nonce}'; style-src 'nonce-${nonce}'; connect-src 'self'; img-src data:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`);
        res.setHeader("x-frame-options", "DENY");
        res.setHeader("referrer-policy", "no-referrer");
        return res.end(consolePage(nonce));
      }
      if (req.method === "GET" && p === "/static/yenrail.js") {
        res.statusCode = 200;
        res.setHeader("content-type", "text/javascript; charset=utf-8");
        res.setHeader("cache-control", "public, max-age=300");
        return res.end(file("sdk/yenrail.js"));
      }
      // a shop's pay button, on the shop's own site: /s/<account>/invoice/<id>, /submit, /reserve, /confirm
      const s = p.match(/^\/s\/(acc_[0-9a-f]{24})(\/.*)$/);
      if (s) {
        res.setHeader("access-control-allow-origin", "*");
        if (req.method === "OPTIONS") {
          res.setHeader("access-control-allow-methods", "GET, POST");
          res.setHeader("access-control-allow-headers", "content-type");
          res.setHeader("access-control-max-age", "600");
          res.statusCode = 204;
          return res.end();
        }
        if (!BUYER.test(s[2])) throw err("not_found", "Not found", 404);
        const acc = await getAccount(s[1]);
        req.url = s[2] + url.search;
        req.yenrailAccess = null;
        return checkoutFor(acc).handler(req, res);
      }
      // a member paying for their organization's plan, from the console
      if (p.startsWith("/billing/pay/")) {
        const rest = p.slice("/billing/pay".length);
        if (!BUYER.test(rest)) throw err("not_found", "Not found", 404);
        req.url = rest + url.search;
        return billing.handler(req, res);
      }
      if (p === "/v1" || p.startsWith("/v1/")) return await v1(req, res, p);
      if (req.method === "POST" && (p.startsWith("/auth/") || p.startsWith("/invites/")) && limiter.over(req, "auth")) throw err("too_many_requests", "Too many attempts; try again in a minute", 429);
      if (p.startsWith("/auth/") || p.startsWith("/console/") || p.startsWith("/invites/")) return await consoleApi(req, res, p, url, send);
      send(404, { error: { code: "not_found", message: "Not found" } });
    } catch (e) {
      const known = e instanceof HostedError || e instanceof CheckoutError || e instanceof W.WebAuthnError || e instanceof S.ApiError;
      if (!known) console.error("[hosted]", e);
      send(known ? e.status : 500, { error: { code: known ? e.code : "server_error", message: known ? e.message : "Server error" } });
    }
  }

  /** Settle signed-ahead payments and send webhooks, for every shop, then for plans. Returns a function that stops it. */
  function watch(everyMs) {
    let running = false;
    const tick = async () => {
      if (running) return;
      running = true;
      try {
        await reconcile();
        for (const acc of await kv.list("a:")) {
          try {
            await checkoutFor(acc).tick();
          } catch (e) {
            console.error("[hosted]", acc.id, e.message);
          }
        }
        await billing.settlePending();
      } finally {
        running = false;
      }
    };
    tick();
    const t = setInterval(tick, everyMs || 15000);
    if (t.unref) t.unref();
    return () => clearInterval(t);
  }

  return { handler, watch, reconcile, sweep, quote, planState, accessIn, checkoutFor, billing, applyPlan, getAccount, store: kv };
}

module.exports = { createHosted, HostedError, privateIp, publicHost, MONTH };
