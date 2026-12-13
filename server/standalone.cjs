// The checkout as a server of its own, set up with environment variables only. For a shop whose site is not Node
// (PHP, Ruby, Java, .NET, a hosted cart): run this next to it, ask it for invoices over HTTP, and put the pay button
// on the page. No code to write on the Node side.
//
//   npx yenrail serve            (or: node server/standalone.cjs, or the Docker image)
//
//   your server:  POST https://pay.example/pay/v1/invoices  { "amount": "1200", "orderId": "A-1" }   (Authorization: Bearer $API_KEY)
//   your page:    <script src="https://pay.example/sdk/yenrail.js"></script>
//                 Yenrail.checkoutButton("#pay", { endpoint: "https://pay.example/pay", invoice: id })
//   your server:  a webhook (payment.paid), or GET https://pay.example/pay/v1/payments/<id>
//
// Settings (see .env.example for all of them):
//   RPC_URL            one node, or several separated by commas (the others are used when the first fails)
//   CHAIN_ID           137 (Polygon, default) or 80002 (Amoy testnet)
//   GAS_WALLET_KEY     or GAS_WALLET_KEY_FILE: the gas wallet's private key (pays gas only; docs/KEY_LEAK.md).
//                      With neither set, the server makes a gas wallet of its own and keeps its key in
//                      GAS_WALLET_FILE (default: gas-wallet.key beside the SQLite file, or in the working folder)
//   GAS_STATION_URL    a gas station (server/gas-station.cjs) that tops the gas wallet up, so the shop never buys
//                      the chain's coin. Default on Polygon with JPYC: the project's, once it runs. "off" for none
//   PAYEE_XPUB         an address per order (scripts/receiving-key.cjs); or PAYEE, one fixed address
//   API_KEY            or API_KEY_FILE: the key your server sends (at least 16 characters); READ_KEY: read only;
//                      REGISTER_KEY: for the register on a counter (it can only make payment links and read them)
//   STORE              sqlite:./data/yenrail.db (default) | file:./data/yenrail.json | postgres://… (or DATABASE_URL)
//   PORT, HOST         default 8787 on 127.0.0.1 (put a TLS proxy in front; HOST=0.0.0.0 in a container)
//   PAY_ORIGINS        your shop's origin(s), so its pages may call the pay routes: https://shop.example (or *)
//   WEBHOOK_URL, WEBHOOK_SECRET
//   SPLITTER, FEE, FEE_RECIPIENT    a deployed PaySplitter and a fee per payment, if you take one
//   ISSUER_NAME, ISSUER_REGISTRATION_NUMBER, ISSUER_ADDRESS, ISSUER_CONTACT, TAX_ROUNDING    receipts (server/receipt.cjs)
//   DENYLIST_FILE      wallet addresses that may not pay, one per line (read again when the file changes)
//   SCREEN_URL         your own screening service: POST { "address": "0x…" } answers { "refuse": true | false }.
//                      No answer, or an answer that is not that, refuses the payment (it fails closed)
//   SHOP_NAME, WALLET_URL, EXPLORER, GAS_FLOOR, CONFIRMATIONS, FROM_BLOCK, TRUST_PROXY, API_ORIGINS, LEADER
//   REDEEM_WALLET      the wallet registered at JPYC EX: turns on /v1/redeemable and /v1/redemptions (back to yen; scripts/redeem.cjs)
//   REDEEM_NOTIFY_AT, REDEEM_TO    redemption.ready once a day at this many yen (default 3000); the only JPYC EX addresses allowed
"use strict";
const fs = require("node:fs");
const http = require("node:http");
const path = require("node:path");
const { ethers } = require("ethers");
const { createCheckout, projectChain, PROJECT_FEE } = require("./checkout.cjs");
const { chainFromEnv, loadEnvFile, ChainConfigError } = require("./chain.cjs");
const { fileKv, memoryKv, scoped } = require("./kv.cjs");

const list = (v) => String(v || "").split(",").map((s) => s.trim()).filter(Boolean);
const secret = (env, name) => {
  const file = String(env[name + "_FILE"] || "").trim();
  return (file ? fs.readFileSync(file, "utf8") : String(env[name] || "")).trim();
};

/**
 * Who may not pay (sanctions lists): a file of addresses, your own screening service, or both. Returns the function
 * createCheckout takes as `screen` (true: refuse), or undefined when neither is set.
 */
function makeScreen(env, log = () => {}) {
  const file = String(env.DENYLIST_FILE || "").trim();
  const url = String(env.SCREEN_URL || "").trim();
  if (!file && !url) return undefined;
  if (url && !/^https?:\/\//.test(url)) throw new ChainConfigError("SCREEN_URL must start with https://");
  if (file && !fs.existsSync(file)) throw new ChainConfigError("DENYLIST_FILE does not exist: " + file);
  let listed = new Set();
  let stamp = -1;
  const load = () => {
    const m = fs.statSync(file).mtimeMs;
    if (m === stamp) return;
    const next = new Set();
    for (const line of fs.readFileSync(file, "utf8").split(/\r?\n/)) {
      const a = line.replace(/#.*$/, "").trim().toLowerCase();
      if (/^0x[0-9a-f]{40}$/.test(a)) next.add(a);
    }
    listed = next;
    stamp = m;
  };
  if (file) load();
  return async (address) => {
    const a = String(address).toLowerCase();
    if (file) {
      try {
        load();
      } catch (e) {
        log({ level: "error", msg: "the denylist could not be read; refusing", error: e.message });
        return true;
      }
      if (listed.has(a)) return true;
    }
    if (!url) return false;
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), Number(env.SCREEN_TIMEOUT_MS || 5000));
    try {
      const r = await fetch(url, { method: "POST", redirect: "manual", signal: ctl.signal, headers: { "content-type": "application/json" }, body: JSON.stringify({ address: a }) });
      const j = r.status === 200 ? await r.json() : null;
      if (j && j.refuse === false) return false;
      if (!(j && j.refuse === true)) log({ level: "error", msg: "the screening service gave no usable answer; refusing", status: r.status });
      return true;
    } catch (e) {
      log({ level: "error", msg: "the screening service was not reached; refusing", error: e.name === "AbortError" ? "timeout" : e.message });
      return true;
    } finally {
      clearTimeout(timer);
    }
  };
}

/** The store named by STORE (or DATABASE_URL). Returns { kv, kind, close, leader? }. */
async function openStore(env) {
  const url = String(env.STORE || env.DATABASE_URL || "sqlite:./data/yenrail.db").trim();
  if (/^postgres(ql)?:\/\//.test(url)) {
    let Pool;
    try {
      ({ Pool } = require("pg"));
    } catch (e) {
      throw new ChainConfigError("STORE is a PostgreSQL address, but the pg package is not installed (npm install pg)");
    }
    const pool = new Pool({ connectionString: url, max: Number(env.PG_POOL || 5) });
    const kv = require("./kv-postgres.cjs").postgresKv(pool, { table: env.PG_TABLE || undefined });
    await kv.init();
    return { kv, kind: "postgres", close: () => pool.end() };
  }
  if (url.startsWith("sqlite:")) {
    const kv = require("./kv-sqlite.cjs").sqliteKv(url.slice(7));
    return { kv, kind: "sqlite", close: () => kv.close() };
  }
  if (url.startsWith("file:")) {
    const kv = fileKv(url.slice(5));
    return { kv, kind: "file", close: () => kv.flush() };
  }
  if (url === "memory:") return { kv: memoryKv(), kind: "memory", close: () => {} };
  throw new ChainConfigError("STORE must be sqlite:<file>, file:<file>, memory: or a postgres:// address");
}

/**
 * @param {object} [env] default process.env
 * @param {{provider?:object, gasWallet?:object, log?:(row:object)=>void}} [opts] for tests: a provider and gas wallet already made
 * @returns {Promise<{server:import('http').Server, checkout:object, config:object, start:()=>Promise<number>, stop:()=>Promise<void>}>}
 */
async function createStandalone(env = process.env, opts = {}) {
  const log = opts.log || ((row) => console.log(JSON.stringify(Object.assign({ t: new Date().toISOString() }, row))));
  const apiKey = secret(env, "API_KEY");
  if (apiKey.length < 16) throw new ChainConfigError("API_KEY is not set, or is shorter than 16 characters (see .env.example)");
  const readKey = secret(env, "READ_KEY") || undefined;
  const registerKey = secret(env, "REGISTER_KEY") || undefined;
  // No gas wallet given: the server keeps one of its own. Its key pays gas and nothing else (it never holds tokens).
  let gasKey = opts.gasWallet ? "unused" : secret(env, "GAS_WALLET_KEY");
  let madeGasWallet = false;
  if (!gasKey) {
    const store0 = String(env.STORE || "").trim();
    const file = String(env.GAS_WALLET_FILE || "").trim() || path.join(store0.startsWith("sqlite:") ? path.dirname(store0.slice(7)) : process.cwd(), "gas-wallet.key");
    if (!fs.existsSync(file)) {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, ethers.Wallet.createRandom().privateKey + "\n", { mode: 0o600 });
      madeGasWallet = true;
    }
    gasKey = fs.readFileSync(file, "utf8").trim();
  }
  const chain = chainFromEnv(Object.assign({}, env, { GAS_WALLET_KEY: gasKey }), { feeOptional: true, rpcOptional: !!opts.provider, provider: opts.provider, gasWallet: opts.gasWallet });
  const fee = String(env.FEE || "").trim();
  if (fee && Number(fee) > 0 && !(chain.splitter && chain.feeRecipient)) throw new ChainConfigError("FEE needs SPLITTER and FEE_RECIPIENT");
  const hookUrl = String(env.WEBHOOK_URL || "").trim();
  if (hookUrl && secret(env, "WEBHOOK_SECRET").length < 16) throw new ChainConfigError("WEBHOOK_URL needs WEBHOOK_SECRET (at least 16 characters)");
  const mount = "/" + String(env.MOUNT || "pay").replace(/^\/+|\/+$/g, "");
  const screen = makeScreen(env, log);
  const store = await openStore(env);
  const explorers = { 137: "https://polygonscan.com/tx/", 80002: "https://amoy.polygonscan.com/tx/" };
  const issuerName = String(env.ISSUER_NAME || "").trim();
  let checkout;
  try {
    checkout = createCheckout({
      provider: chain.provider, gasWallet: chain.gasWallet, chainId: chain.chainId,
      token: chain.token, tokenName: chain.tokenName, tokenVersion: chain.tokenVersion, decimals: chain.decimals, symbol: env.SYMBOL || "JPYC",
      payeeKey: chain.payeeKey, payee: chain.payee,
      // no FEE: the project's 1 JPYC on Polygon (its PaySplitter unless SPLITTER names another), nothing elsewhere
      splitter: chain.splitter, fee: fee || (chain.splitter && !projectChain(chain.chainId, chain.token) ? "0" : undefined), feeRecipient: chain.feeRecipient,
      apiKey, readKey, registerKey, relays: list(env.RELAYS).length ? list(env.RELAYS) : undefined, apiOrigins: list(env.API_ORIGINS), payOrigins: String(env.PAY_ORIGINS || "").trim() === "*" ? "*" : list(env.PAY_ORIGINS),
      webhooks: hookUrl ? [{ url: hookUrl, secret: secret(env, "WEBHOOK_SECRET") }] : undefined,
      store: scoped(store.kv, "shop:"),
      shopName: env.SHOP_NAME || "", walletUrl: env.WALLET_URL || undefined,
      explorer: env.EXPLORER || explorers[chain.chainId] || undefined,
      issuer: issuerName ? { name: issuerName, registrationNumber: env.ISSUER_REGISTRATION_NUMBER || undefined, address: env.ISSUER_ADDRESS || undefined, contact: env.ISSUER_CONTACT || undefined } : undefined,
      taxRounding: env.TAX_ROUNDING || undefined,
      gasFloor: env.GAS_FLOOR === "" || env.GAS_FLOOR == null ? undefined : env.GAS_FLOOR,
      confirmations: env.CONFIRMATIONS ? Number(env.CONFIRMATIONS) : undefined,
      fromBlock: env.FROM_BLOCK ? Number(env.FROM_BLOCK) : undefined,
      rateLimit: { trustProxy: /^[0-9]+$/.test(String(env.TRUST_PROXY || "").trim()) ? Number(env.TRUST_PROXY) : /^(true|yes)$/i.test(String(env.TRUST_PROXY || "")), perMinute: env.RATE_LIMIT ? Number(env.RATE_LIMIT) : undefined },
      dashboard: !/^(0|false|no)$/i.test(String(env.DASHBOARD || "")),
      redeem: String(env.REDEEM_WALLET || "").trim() ? { wallet: String(env.REDEEM_WALLET).trim(), notifyAt: env.REDEEM_NOTIFY_AT || undefined, to: list(env.REDEEM_TO).length ? list(env.REDEEM_TO) : undefined } : undefined,
      screen,
    });
  } catch (e) {
    await Promise.resolve(store.close()).catch(() => {});
    throw e;
  }

  const sdkFile = path.join(__dirname, "..", "sdk", "yenrail.js");
  let sdk = null; // read once: the file does not change while the server runs
  const server = http.createServer((req, res) => {
    const t0 = Date.now();
    const url = req.url || "/";
    const p = url.split("?")[0];
    res.on("finish", () => {
      // no client address and no query string are logged; ids in the path are random and say nothing about a person
      if (p !== "/healthz" && p !== "/readyz") log({ level: res.statusCode >= 500 ? "error" : "info", msg: "request", method: req.method, path: p, status: res.statusCode, ms: Date.now() - t0 });
    });
    if (req.method === "GET" && p === "/sdk/yenrail.js") {
      if (!sdk) sdk = fs.readFileSync(sdkFile);
      res.statusCode = 200;
      res.setHeader("content-type", "text/javascript; charset=utf-8");
      res.setHeader("cache-control", "public, max-age=300");
      res.setHeader("access-control-allow-origin", "*");
      res.setHeader("cross-origin-resource-policy", "cross-origin");
      res.setHeader("x-content-type-options", "nosniff");
      return res.end(sdk);
    }
    if (!active) {
      // a standby: alive, but not the server that writes. A load balancer that asks /readyz sends it nothing
      res.statusCode = p === "/healthz" ? 200 : 503;
      res.setHeader("content-type", "application/json; charset=utf-8");
      res.setHeader("cache-control", "no-store");
      return res.end(JSON.stringify(p === "/healthz" ? { ok: true, standby: true } : { error: { code: "standby", message: "This server is standing by; another one is serving" } }));
    }
    if (p === "/healthz" || p === "/readyz") return checkout.handler(req, res);
    if (p === mount || p.startsWith(mount + "/")) {
      req.url = url.slice(mount.length) || "/";
      return checkout.handler(req, res);
    }
    res.statusCode = 404;
    res.setHeader("content-type", "application/json; charset=utf-8");
    res.end(JSON.stringify({ error: { code: "not_found", message: "Not found" } }));
  });
  server.requestTimeout = 30000;
  server.headersTimeout = 15000;
  server.keepAliveTimeout = 65000; // longer than a load balancer's usual 60 s, so it never reuses a closed connection

  let stopWatch = null;
  let lead = null;
  let stopped = false;
  // with PostgreSQL several servers may run; only the one holding the lock serves and writes (LEADER=0 turns this off)
  const elect = store.kind === "postgres" && !/^(0|false|no)$/i.test(String(env.LEADER || ""));
  let active = !elect;
  const config = { chainId: chain.chainId, mount, store: store.kind, receiving: chain.payeeKey ? "per_order" : "one_address", gasWallet: await chain.gasWallet.getAddress(), fee: chain.splitter ? fee || "0" : "0" };

  async function stop() {
    if (stopped) return;
    stopped = true;
    if (stopWatch) stopWatch();
    if (checkout.events) checkout.events.stop();
    const closed = new Promise((ok) => server.close(() => ok()));
    if (server.closeIdleConnections) server.closeIdleConnections(); // requests in flight finish; idle keep-alive sockets go now
    await closed;
    await checkout.idle(); // a payment being sent and its notices are written before the store closes
    if (lead) await lead.release().catch(() => {});
    await Promise.resolve(store.close()).catch(() => {});
    log({ level: "info", msg: "stopped" });
  }

  // The gas station sends a new gas wallet its first coin, and keeps topping up a wallet whose payments pay the fee.
  const stationUrl = (() => {
    const v = String(env.GAS_STATION_URL || "").trim();
    if (v.toLowerCase() === "off") return null;
    return v || (projectChain(chain.chainId, chain.token) ? PROJECT_FEE.gasStation : null);
  })();
  async function askStation() {
    if (!stationUrl || !chain.gasWallet) return null;
    try {
      const r = await fetch(stationUrl.replace(/\/+$/, "") + "/register", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ address: await chain.gasWallet.getAddress() }), signal: AbortSignal.timeout(30000) });
      const j = await r.json().catch(() => ({}));
      log({ level: r.ok ? "info" : "warn", msg: "gas station", status: r.status, seeded: !!j.seeded, reason: j.reason || (j.error && j.error.code) || null });
      return j;
    } catch (e) {
      log({ level: "warn", msg: "gas station unreachable", error: String(e.message).slice(0, 120) });
      return null;
    }
  }
  const serve = () => {
    if (stopped) return;
    active = true;
    stopWatch = checkout.watch(env.WATCH_MS ? Number(env.WATCH_MS) : undefined);
    log(Object.assign({ level: "info", msg: "serving", port: server.address().port }, config));
    if (madeGasWallet) log({ level: "info", msg: "made a gas wallet", address: config.gasWallet });
    stationReady = askStation();
  };
  let stationReady = Promise.resolve(null);
  let leading = Promise.resolve(); // settles once this server is the one that serves

  /**
   * Listens, then serves. With PostgreSQL it serves only once it holds the lock; until then it is a standby that
   * answers /healthz and refuses the rest with 503. Resolves with the port as soon as it listens.
   */
  async function start() {
    const port = env.PORT === undefined || env.PORT === "" ? 8787 : Number(env.PORT);
    await new Promise((ok, fail) => {
      server.once("error", fail);
      server.listen(port, env.HOST || "127.0.0.1", ok);
    });
    if (!elect) serve();
    else {
      leading = store.kv
        .leader("yenrail:" + (env.LEADER_NAME || mount), {
          retryMs: env.LEADER_RETRY_MS ? Number(env.LEADER_RETRY_MS) : undefined,
          onWaiting: () => log({ level: "info", msg: "standby: another server holds the lock; waiting to take over" }),
          onLost: (e) => {
            log({ level: "error", msg: "the database connection that held the lock was lost; stopping", error: e.message });
            stop().finally(() => opts.exit !== false && process.exit(1));
          },
        })
        .then((l) => {
          lead = l;
          if (stopped) return l.release();
          serve();
        });
      leading.catch((e) => log({ level: "error", msg: "could not ask for the lock", error: e.message }));
    }
    return server.address().port;
  }

  return { server, checkout, config, start, stop, isActive: () => active, get leading() { return leading; }, get gasStation() { return stationReady; } };
}

if (require.main === module) {
  loadEnvFile(path.join(process.cwd(), ".env"));
  Promise.resolve()
    .then(() => require("./chain.cjs").mainnetGuard())
    .then(() => createStandalone())
    .then((s) => {
      const bye = () => s.stop().then(() => process.exit(0), () => process.exit(1));
      process.on("SIGTERM", bye);
      process.on("SIGINT", bye);
      return s.start();
    })
    .catch((e) => {
      console.error(e instanceof ChainConfigError || e.code === "bad_config" ? "yenrail: " + e.message : e);
      process.exit(1);
    });
}

module.exports = { createStandalone, openStore, makeScreen };
