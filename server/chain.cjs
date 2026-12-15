// The `chain` object the templates take, built from environment variables, for a real network.
//   RPC_URL            your node (an RPC provider's URL). Several, separated by commas: the next is used when one fails.
//                      Empty on Polygon (137) or Amoy (80002): public nodes checked to work (server/rpc.cjs DEFAULT_RPC)
//   CHAIN_ID           137 (Polygon, the default) or 80002 (Amoy testnet)
//   GAS_WALLET_KEY     the gas wallet's private key: pays gas, holds the chain's coin only (docs/KEY_LEAK.md)
//   PAYEE_XPUB         the shop's xpub (scripts/receiving-key.cjs): an address per order. Or PAYEE: one fixed address
//   FEE_RECIPIENT      where the fee per payment goes (5 JPYC on Polygon by default) (yours, or the operator's)
//   SPLITTER, ESCROW, SUBSCRIPTIONS   the deployed contracts (only those your template uses)
//   TOKEN, TOKEN_NAME, TOKEN_VERSION, DECIMALS   only for a token other than JPYC
const { ethers } = require("ethers");
const Yenrail = require("../sdk/yenrail.js");
const { FailoverProvider, rpcUrlsFor } = require("./rpc.cjs");

class ChainConfigError extends Error {}

function chainFromEnv(env = process.env, opts = {}) {
  const need = (k) => {
    const v = String(env[k] || "").trim();
    if (!v) throw new ChainConfigError(`${k} is not set (see .env.example)`);
    return v;
  };
  const addr = (k, required) => {
    const v = String(env[k] || "").trim();
    if (!v) {
      if (required) throw new ChainConfigError(`${k} is not set (see .env.example)`);
      return undefined;
    }
    if (!ethers.isAddress(v)) throw new ChainConfigError(`${k} is not an address`);
    return ethers.getAddress(v);
  };
  const chainId = Number(env.CHAIN_ID || 137);
  // RPC_URL empty: the public nodes checked for this chain (server/rpc.cjs DEFAULT_RPC); none when a provider is given
  const rpcUrls = opts.provider ? rpcUrlsFor(env.RPC_URL, -1) : rpcUrlsFor(env.RPC_URL, chainId);
  if (!rpcUrls.length && !opts.rpcOptional) need("RPC_URL");
  for (const u of rpcUrls) if (!/^https?:\/\//.test(u)) throw new ChainConfigError("RPC_URL must start with https://");
  const rpcUrl = rpcUrls[0];
  // no result cache: the gas wallet's next transaction must read a fresh count, also right after its last one
  const one = (u) => new ethers.JsonRpcProvider(u, chainId, { staticNetwork: true, cacheTimeout: -1 });
  // with several nodes, a call the first node refuses (down, a limit, an older block it does not keep) goes to the next
  const provider = opts.provider || (rpcUrls.length > 1 ? new FailoverProvider(rpcUrls, chainId) : one(rpcUrl));
  let gasWallet = opts.gasWallet;
  // escrow (gasOptional): the buyer's own wallet opens the deal, so no gas wallet is needed
  if (!gasWallet && !(opts.gasOptional && !env.GAS_WALLET_KEY)) {
    const key = need("GAS_WALLET_KEY");
    if (/\s/.test(key.trim()) && key.trim().split(/\s+/).length >= 12) throw new ChainConfigError("GAS_WALLET_KEY looks like a recovery phrase; give the gas wallet's private key, never the shop's phrase");
    try {
      gasWallet = new ethers.Wallet(key, provider);
    } catch (e) {
      throw new ChainConfigError("GAS_WALLET_KEY is not a private key (0x and 64 hex characters)");
    }
  }
  const xpub = String(env.PAYEE_XPUB || "").trim();
  if (xpub && !/^xpub|^tpub/.test(xpub)) throw new ChainConfigError("PAYEE_XPUB must be an xpub (public). Never put a private key or phrase here");
  const payee = addr("PAYEE");
  if (!xpub && !payee && !opts.payeeOptional) throw new ChainConfigError("Set PAYEE_XPUB (an address per order) or PAYEE (one address)");
  let token;
  if (env.TOKEN) token = { token: addr("TOKEN", true), tokenName: need("TOKEN_NAME"), tokenVersion: need("TOKEN_VERSION"), decimals: Number(need("DECIMALS")) };
  else {
    const t = Yenrail.token(chainId, "JPYC");
    token = { token: t.token, tokenName: t.tokenName, tokenVersion: t.tokenVersion, decimals: t.decimals };
  }
  const feeRecipient = addr("FEE_RECIPIENT", !opts.feeOptional);
  if (payee && gasWallet && gasWallet.address && ethers.getAddress(payee) === gasWallet.address) throw new ChainConfigError("PAYEE must not be the gas wallet");
  return Object.assign({ provider, rpcUrl, chainId, gasWallet: gasWallet || null, feeRecipient, payeeKey: xpub || undefined, payee, splitter: addr("SPLITTER"), escrow: addr("ESCROW"), subscriptions: addr("SUBSCRIPTIONS") }, token);
}

/**
 * The contracts are unaudited. A server started from the command line runs on a test network (Amoy 80002, a local
 * chain 31337) unless its operator writes ALLOW_MAINNET=1, having read SECURITY.md. Throws ChainConfigError otherwise.
 */
function mainnetGuard(env = process.env) {
  const chainId = Number(env.CHAIN_ID || 137);
  if (chainId === 80002 || chainId === 31337 || String(env.ALLOW_MAINNET || "").trim() === "1") return;
  throw new ChainConfigError(
    `CHAIN_ID ${chainId} moves real money, and these contracts are unaudited. Use the Amoy testnet (CHAIN_ID=80002), ` +
      "or set ALLOW_MAINNET=1 once you have read SECURITY.md and accept the risk",
  );
}

/** Reads KEY=value lines from a file into process.env (values already set win). No dependency. */
function loadEnvFile(file) {
  const fs = require("node:fs");
  if (!fs.existsSync(file)) return;
  for (const line of fs.readFileSync(file, "utf8").split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*?)\s*$/);
    if (!m || line.trim().startsWith("#")) continue;
    const q = m[2].match(/^"(.*)"$|^'(.*)'$/);
    const v = q ? q[1] ?? q[2] : m[2].replace(/\s+#.*$/, "").replace(/^#.*$/, ""); // KEY=value  # a comment
    if (process.env[m[1]] === undefined) process.env[m[1]] = v;
  }
}

module.exports = { chainFromEnv, loadEnvFile, mainnetGuard, ChainConfigError };
