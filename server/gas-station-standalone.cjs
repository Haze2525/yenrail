// The gas station as a server of its own, set up from environment variables (npx yenrail gas-station).
//   RPC_URL            the chain's node (several, separated by commas)
//   CHAIN_ID           137 (Polygon, the default) or 80002 (Amoy)
//   STATION_KEY_FILE   a file holding the station wallet's private key: it holds the chain's coin and nothing else
//   FEE_RECIPIENT      payments count when their fee went here (default on Polygon: the project's address)
//   MIN_FEE            the least fee that counts (default 5)
//   SPLITTER, SUBSCRIPTIONS, TOKEN   default: the ones deployed for everyone, and JPYC
//   STORE              sqlite:<file> (default sqlite:./gas-station.db) or memory:
//   SEED, LOW, TARGET, PER_PAYMENT, RESERVE, SEEDS_PER_DAY   see server/gas-station.cjs
//   DENYLIST_FILE      addresses never topped up, one per line
//   PORT (default 8790), HOST (default 127.0.0.1), TRUST_PROXY, FROM_BLOCK, EVERY_MS (default 60000)
"use strict";
const fs = require("node:fs");
const http = require("node:http");
const { ethers } = require("ethers");
const { FailoverProvider, rpcUrlsFor } = require("./rpc.cjs");
const Yenrail = require("../sdk/yenrail.js");
const { createGasStation } = require("./gas-station.cjs");
const { PROJECT_FEE } = require("./checkout.cjs");
const { memoryKv } = require("./kv.cjs");

async function createGasStationStandalone(env = process.env, opts = {}) {
  const chainId = Number(env.CHAIN_ID || 137);
  const need = (k) => {
    const v = String(env[k] || "").trim();
    if (!v) throw new Error(`${k} is not set`);
    return v;
  };
  let provider = opts.provider;
  if (!provider) {
    const urls = rpcUrlsFor(env.RPC_URL, chainId); // empty: the public nodes in server/rpc.cjs DEFAULT_RPC
    if (!urls.length) need("RPC_URL");
    const one = (u) => new ethers.JsonRpcProvider(u, chainId, { staticNetwork: true, cacheTimeout: -1 });
    provider = urls.length > 1 ? new FailoverProvider(urls, chainId) : one(urls[0]); // server/rpc.cjs: a refused call goes to the next node
  }
  const signer = opts.signer || new ethers.Wallet(fs.readFileSync(need("STATION_KEY_FILE"), "utf8").trim(), provider);
  const onProject = PROJECT_FEE.chains.includes(chainId) || chainId === 80002; // Amoy has the contracts at the same addresses
  const token = env.TOKEN || Yenrail.token(chainId, "JPYC").token;
  const feeRecipient = env.FEE_RECIPIENT || (PROJECT_FEE.chains.includes(chainId) ? PROJECT_FEE.recipient : need("FEE_RECIPIENT"));
  const storeUrl = String(env.STORE || "sqlite:./gas-station.db").trim();
  let kv;
  let close = () => {};
  if (storeUrl === "memory:") kv = memoryKv();
  else if (storeUrl.startsWith("sqlite:")) {
    const { sqliteKv } = require("./kv-sqlite.cjs");
    kv = sqliteKv(storeUrl.slice(7));
    close = () => kv.close && kv.close();
  } else throw new Error("STORE must be sqlite:<file> or memory:");
  const deny = () => {
    const f = String(env.DENYLIST_FILE || "").trim();
    return f && fs.existsSync(f) ? new Set(fs.readFileSync(f, "utf8").split(/\r?\n/).map((s) => s.trim().toLowerCase()).filter(Boolean)) : new Set();
  };
  const station = createGasStation({
    signer, token, feeRecipient,
    splitter: env.SPLITTER || (onProject ? PROJECT_FEE.splitter : need("SPLITTER")),
    subscriptions: env.SUBSCRIPTIONS || (onProject ? PROJECT_FEE.subscriptions : undefined),
    minFee: env.MIN_FEE || PROJECT_FEE.amount, seed: env.SEED, low: env.LOW, target: env.TARGET, perPayment: env.PER_PAYMENT, reserve: env.RESERVE,
    seedsPerDay: env.SEEDS_PER_DAY ? Number(env.SEEDS_PER_DAY) : undefined,
    fromBlock: env.FROM_BLOCK ? Number(env.FROM_BLOCK) : undefined,
    trustProxy: env.TRUST_PROXY ? (env.TRUST_PROXY === "true" ? true : Number(env.TRUST_PROXY)) : undefined,
    store: { get: (k) => kv.get(k), set: (k, v) => kv.set(k, v) },
    screen: async (a) => deny().has(a.toLowerCase()),
  });
  const server = http.createServer(station.handler);
  let stopWatch = null;
  return {
    station, server,
    async start() {
      await new Promise((ok) => server.listen(env.PORT === undefined || env.PORT === "" ? 8790 : Number(env.PORT), env.HOST || "127.0.0.1", ok));
      stopWatch = station.watch(env.EVERY_MS ? Number(env.EVERY_MS) : undefined);
      return server.address().port;
    },
    async stop() {
      if (stopWatch) stopWatch();
      await new Promise((ok) => server.close(ok));
      close();
    },
  };
}

module.exports = { createGasStationStandalone };
