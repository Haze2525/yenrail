// The marketplace server (server/marketplace.cjs) on its own, set up with environment variables only. For a site that
// is not Node (PHP, Python, Ruby, Go, Java, .NET): run it next to the site and call it over HTTP.
//
//   npx yenrail market            (or: node server/market-standalone.cjs, or the Docker image with this command)
//
//   your server:  POST https://market.example/v1/sessions { "userId": "42" }            -> a token for user 42's pages
//                 POST https://market.example/v1/deals { "orderId": "A-1", "payerId": "42", "payeeId": "7", "amount": "10000" }
//   your page:    <script src="https://market.example/sdk/yenrail.js"></script>
//                 Yenrail.marketPanel("#deal", { endpoint: "https://market.example", token: () => fetch("/escrow-token").then(r => r.text()), dealId })
//   your server:  webhooks (deal.funded, deal.delivered, deal.closed, deal.reminder, ...), or GET /v1/deals/<id>
//
// Settings:
//   RPC_URL, CHAIN_ID          the node(s) and the chain (137 Polygon, 80002 Amoy)
//   GAS_WALLET_KEY             or GAS_WALLET_KEY_FILE: the relayer's key (pays gas only; docs/KEY_LEAK.md)
//   ESCROW                     the ServiceEscrow contract (deploy one per token: docs/DEPLOYMENT.md)
//   TOKEN, TOKEN_NAME, TOKEN_VERSION, DECIMALS     another token than JPYC
//   API_KEY                    or API_KEY_FILE: the key your server sends (at least 16 characters)
//   STORE                      sqlite:./data/market.db (default) | file:./data/market.json | postgres://… (or DATABASE_URL)
//   PORT, HOST                 default 8788 on 127.0.0.1 (put a TLS proxy in front; HOST=0.0.0.0 in a container)
//   MARKET_ORIGINS             your site's origin(s), so its pages may call /config and /me/* (comma separated)
//   WEBHOOK_URL, WEBHOOK_SECRET
//   FEE_RATE, FEE_FIXED, FEE_RECIPIENT    your fee, out of what the payee receives: FEE_RATE percent (rounded down) plus FEE_FIXED, per deal
//   FEE_TIERS                  instead of FEE_RATE: rates by bands of the price, like income tax: "0:10,10000:5" = 10% of the
//                              first 10,000 and 5% of the rest. Each rate applies only to the part of the price in its band
//   FEE_MIN, FEE_MAX           the fee is never below FEE_MIN or above FEE_MAX
//   BUYER_FEE_RATE, BUYER_FEE_FIXED, BUYER_FEE_TIERS, BUYER_FEE_MIN, BUYER_FEE_MAX    a fee the payer pays on top of the price
//                              (same forms). A deal whose fees would leave the payee nothing is refused (fee_too_high)
//                              Your server can also send fee and buyerFee with a deal: that deal uses them instead
//   CONSENT_VERSION, CONSENT_FILE         what users agree to before they use the escrow (one item per line); a new version asks everyone again
//   ELIGIBLE_URL               your own check: POST { "userId": "...", "role": "payer" | "payee" } answers { "ok": true }. No answer refuses (fails closed)
//   DENYLIST_FILE, SCREEN_URL  wallets that may not use it (sanctions lists), as for the checkout server
//   RESERVE_DAYS (3), WALLET_CHANGE_HOURS (72), DELIVER_DAYS (14), REVIEW_DAYS (7), REVISION_DAYS (7), REJECTS (2), OFFER_DAYS (7)
//   WALLET_URL, PUBLIC_RPC_URL, APP_NAME, FROM_BLOCK, CONFIRMATIONS, POLL_MS, LIMIT_USER_OPEN, LIMIT_SITE_OPEN, MAX_PAYER_DAYS
"use strict";
const fs = require("node:fs");
const http = require("node:http");
const path = require("node:path");
const { ethers } = require("ethers");
const { createMarketplace } = require("./marketplace.cjs");
const { chainFromEnv, ChainConfigError } = require("./chain.cjs");
const { FailoverProvider, eip1193Of } = require("./rpc.cjs");
const { openStore, makeScreen } = require("./standalone.cjs");

const secret = (env, name) => {
  const file = String(env[name + "_FILE"] || "").trim();
  return (file ? fs.readFileSync(file, "utf8") : String(env[name] || "")).trim();
};
const int = (env, k, d) => {
  if (env[k] == null || env[k] === "") return d;
  const v = Number(env[k]);
  if (!Number.isInteger(v) || v < 0) throw new ChainConfigError(`${k} must be a whole number`);
  return v;
};

/**
 * A fee rule from <prefix>_RATE (percent, up to 2 decimals) or <prefix>_TIERS ("from:percent,..."), <prefix>_FIXED,
 * <prefix>_MIN and <prefix>_MAX (token units). The rate part rounds down. Returns undefined when none is set.
 */
function feeFromEnv(env, decimals, prefix = "FEE") {
  const get = (k) => String(env[prefix + "_" + k] || "").trim();
  const [rate, tiers, fixed, min, max] = ["RATE", "TIERS", "FIXED", "MIN", "MAX"].map(get);
  if (!rate && !tiers && !fixed && !min) {
    if (max) throw new ChainConfigError(`${prefix}_MAX needs a fee to cap (${prefix}_RATE, ${prefix}_TIERS or ${prefix}_FIXED)`);
    return undefined;
  }
  const PCT = /^\d{1,2}(\.\d{1,2})?$/;
  const bpsOf = (p, k) => {
    if (!PCT.test(p)) throw new ChainConfigError(`${k} is a percent such as 1 or 2.5`);
    return BigInt(Math.round(Number(p) * 100));
  };
  const amountOf = (v, k) => {
    let x;
    try {
      x = ethers.parseUnits(v, decimals);
    } catch (e) {
      x = -1n;
    }
    if (x < 0n) throw new ChainConfigError(`${k} must be an amount such as 500 or 0.5`);
    return x;
  };
  if (rate && tiers) throw new ChainConfigError(`Set ${prefix}_RATE or ${prefix}_TIERS, not both`);
  let bands = rate ? [{ from: 0n, bps: bpsOf(rate, prefix + "_RATE") }] : [];
  if (tiers) {
    bands = tiers.split(",").map((part) => {
      const m = part.trim().match(/^([0-9.]+):([0-9.]+)$/);
      if (!m) throw new ChainConfigError(`${prefix}_TIERS is "from:percent" pairs, such as 0:10,10000:5`);
      return { from: amountOf(m[1], prefix + "_TIERS"), bps: bpsOf(m[2], prefix + "_TIERS") };
    });
    if (bands[0].from !== 0n) throw new ChainConfigError(`${prefix}_TIERS starts from 0, such as 0:10,10000:5`);
    for (let i = 1; i < bands.length; i++) if (bands[i].from <= bands[i - 1].from) throw new ChainConfigError(`${prefix}_TIERS goes up: each band starts above the one before`);
  }
  const base = fixed ? amountOf(fixed, prefix + "_FIXED") : 0n;
  const lo = min ? amountOf(min, prefix + "_MIN") : null;
  const hi = max ? amountOf(max, prefix + "_MAX") : null;
  if (lo != null && hi != null && lo > hi) throw new ChainConfigError(`${prefix}_MIN is above ${prefix}_MAX`);
  return (price) => {
    let fee = base;
    // like income tax: each rate applies only to the part of the price inside its band (no jump at a band's edge)
    for (let i = 0; i < bands.length; i++) {
      const top = i + 1 < bands.length ? bands[i + 1].from : price;
      const part = (price < top ? price : top) - bands[i].from;
      if (part > 0n) fee += (part * bands[i].bps) / 10000n;
    }
    if (lo != null && fee < lo) fee = lo;
    if (hi != null && fee > hi) fee = hi;
    return fee;
  };
}

/** ELIGIBLE_URL: the site's own answer to "may this user use the escrow?". Anything but { ok: true } is a no. */
function eligibleFromEnv(env) {
  const url = String(env.ELIGIBLE_URL || "").trim();
  if (!url) return undefined;
  if (!/^https?:\/\//.test(url)) throw new ChainConfigError("ELIGIBLE_URL must start with https://");
  const key = secret(env, "API_KEY");
  return async (userId, role) => {
    try {
      const r = await fetch(url, { method: "POST", headers: { "content-type": "application/json", authorization: "Bearer " + key }, body: JSON.stringify({ userId, role }), signal: AbortSignal.timeout(5000) });
      const j = await r.json();
      return r.ok && j && j.ok === true;
    } catch (e) {
      return false;
    }
  };
}

/**
 * @param {object} [env] process.env by default
 * @param {{provider?:object, gasWallet?:object, eip1193?:object}} [opts] for tests: a provider and relayer already made
 */
async function createMarketStandalone(env = process.env, opts = {}) {
  const chain = chainFromEnv(Object.assign({}, env, { GAS_WALLET_KEY: opts.gasWallet ? "unused" : secret(env, "GAS_WALLET_KEY") }), { feeOptional: true, payeeOptional: true, rpcOptional: !!opts.provider, provider: opts.provider, gasWallet: opts.gasWallet });
  if (!chain.escrow) throw new ChainConfigError("ESCROW is not set: the ServiceEscrow contract's address");
  const apiKey = secret(env, "API_KEY");
  if (apiKey.length < 16) throw new ChainConfigError("API_KEY must be at least 16 characters");
  const store = await openStore(Object.assign({}, env, { STORE: env.STORE || env.DATABASE_URL || "sqlite:./data/market.db" }));
  const fee = feeFromEnv(env, chain.decimals, "FEE");
  const buyerFee = feeFromEnv(env, chain.decimals, "BUYER_FEE");
  if ((fee || buyerFee) && !chain.feeRecipient) throw new ChainConfigError("FEE_RECIPIENT is required with a fee (FEE_* or BUYER_FEE_*)");
  let consent;
  if (env.CONSENT_VERSION) {
    const file = String(env.CONSENT_FILE || "").trim();
    if (!file || !fs.existsSync(file)) throw new ChainConfigError("CONSENT_FILE (one item per line) is required with CONSENT_VERSION");
    consent = { version: String(env.CONSENT_VERSION), items: fs.readFileSync(file, "utf8").split(/\r?\n/).map((s) => s.trim()).filter(Boolean) };
  }
  const webhook = String(env.WEBHOOK_URL || "").trim();
  if (webhook && secret(env, "WEBHOOK_SECRET").length < 16) throw new ChainConfigError("WEBHOOK_SECRET must be at least 16 characters");
  const limits = {};
  if (env.LIMIT_USER_OPEN) limits.userOpenMax = ethers.parseUnits(String(env.LIMIT_USER_OPEN), chain.decimals);
  if (env.LIMIT_SITE_OPEN) limits.globalOpenMax = ethers.parseUnits(String(env.LIMIT_SITE_OPEN), chain.decimals);
  if (env.MAX_PAYER_DAYS) limits.maxPayerDays = int(env, "MAX_PAYER_DAYS", null);

  const market = createMarketplace({
    apiKey, escrow: chain.escrow, token: chain.token, tokenName: chain.tokenName, tokenVersion: chain.tokenVersion, decimals: chain.decimals, chainId: chain.chainId,
    relayer: chain.gasWallet, rpcUrl: chain.rpcUrl,
    // the SDK's reads (the watcher) go through the same nodes as the server's, moving on when one refuses
    eip1193: opts.eip1193 || (chain.provider instanceof FailoverProvider ? eip1193Of(chain.provider) : undefined),
    store: store.kv, fee, buyerFee, feeRecipient: chain.feeRecipient, consent,
    eligible: eligibleFromEnv(env), sanctions: makeScreen(env), endpoints: webhook ? [{ url: webhook, secret: secret(env, "WEBHOOK_SECRET") }] : [],
    reserveDays: int(env, "RESERVE_DAYS", 3), walletChangeHours: int(env, "WALLET_CHANGE_HOURS", 72), limits,
    defaults: { deliverDays: int(env, "DELIVER_DAYS", 14), reviewDays: int(env, "REVIEW_DAYS", 7), revisionDays: int(env, "REVISION_DAYS", 7), rejects: int(env, "REJECTS", 2), offerDays: int(env, "OFFER_DAYS", 7) },
    walletUrl: env.WALLET_URL || undefined, publicRpcUrl: env.PUBLIC_RPC_URL || undefined, appName: env.APP_NAME || undefined,
    allowedOrigins: String(env.MARKET_ORIGINS || "").split(",").map((s) => s.trim()).filter(Boolean),
    fromBlock: env.FROM_BLOCK ? Number(env.FROM_BLOCK) : undefined, confirmations: env.CONFIRMATIONS != null && env.CONFIRMATIONS !== "" ? Number(env.CONFIRMATIONS) : undefined,
    ledgerPath: env.LEDGER_FILE || undefined,
  });
  const sdkFile = path.join(__dirname, "..", "sdk", "yenrail.js");
  const server = http.createServer((req, res) => {
    if (req.method === "GET" && req.url.split("?")[0] === "/sdk/yenrail.js") {
      res.setHeader("content-type", "text/javascript; charset=utf-8");
      res.setHeader("access-control-allow-origin", "*");
      res.setHeader("cache-control", "public, max-age=300");
      return res.end(fs.readFileSync(sdkFile));
    }
    market.handler(req, res);
  });
  const port = env.PORT != null ? Number(env.PORT) : 8788;
  const host = env.HOST || "127.0.0.1";
  return {
    market, server,
    start: () => new Promise((resolve) => server.listen(port, host, () => {
      market.start(Number(env.POLL_MS) || 15000);
      console.error(`[market] listening on http://${host}:${server.address().port} (chain ${chain.chainId}, escrow ${chain.escrow}, store ${store.kind})`);
      resolve(server.address().port);
    })),
    stop: async () => {
      market.stop();
      await new Promise((r) => server.close(() => r()));
      if (store.close) await store.close();
    },
  };
}

module.exports = { createMarketStandalone, feeFromEnv };

if (require.main === module) {
  require("./chain.cjs").loadEnvFile(path.join(process.cwd(), ".env"));
  Promise.resolve()
    .then(() => require("./chain.cjs").mainnetGuard())
    .then(() => createMarketStandalone())
    .then((s) => {
      const bye = () => s.stop().then(() => process.exit(0), () => process.exit(1));
      process.on("SIGTERM", bye);
      process.on("SIGINT", bye);
      return s.start();
    })
    .catch((e) => {
      console.error(e instanceof ChainConfigError || e.code === "bad_config" ? "yenrail market: " + e.message : e);
      process.exit(1);
    });
}
