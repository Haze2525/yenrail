// Several nodes behind one provider: a call goes to the nodes in order and moves on whenever the failure is the
// node's (an HTTP error, a timeout, a limit such as an older block's state or a log range), not the chain's. A revert,
// a nonce that is too low or funds that are short are the chain's answer and come back from the first node that gives
// them. A node that did not answer is asked last for a while, and a transaction a node already has counts as sent.
//
// ethers' FallbackProvider (quorum 1) also moves on from a node's error; this one adds the rest period, the "already
// known" case and one place to read which errors are whose. Free public nodes refuse in all these ways (Polygon,
// 2026-12-14), and all of a shop's nodes can fail at the same moment: what must not follow from that is a payment
// reported as failed (see sentTx in checkout.cjs).
const { ethers } = require("ethers");

// the chain's answers: every node gives the same, so the next one is not asked
const CHAIN_ANSWER = /revert|nonce too low|nonce has already been used|insufficient funds|replacement transaction underpriced|transaction underpriced|intrinsic gas too low|exceeds block gas limit|invalid sender|already known|known transaction/i;
// a transaction the node already has: sending it again elsewhere is the same transaction, so this is a success
const ALREADY_SENT = /already known|known transaction|alreadyknown/i;

const chainAnswer = (err) => !!err && (err.code === 3 || CHAIN_ANSWER.test(String(err.message || "")));

function withTimeout(promise, ms) {
  let timer;
  return Promise.race([
    promise,
    new Promise((_, fail) => {
      timer = setTimeout(() => fail(Object.assign(new Error("The node did not answer in " + ms + " ms"), { code: "TIMEOUT" })), ms);
      if (timer.unref) timer.unref();
    }),
  ]).finally(() => clearTimeout(timer));
}

class FailoverProvider extends ethers.JsonRpcProvider {
  /**
   * @param {string[]} urls the nodes, the preferred first
   * @param {number} chainId
   * @param {{ timeoutMs?: number, restMs?: number, nodes?: object[] }} [opts] nodes: providers to use instead of urls (tests)
   */
  constructor(urls, chainId, opts = {}) {
    super(urls[0], chainId, { staticNetwork: true, cacheTimeout: -1, batchMaxCount: 1 });
    this.nodes = opts.nodes || urls.map((u) => new ethers.JsonRpcProvider(u, chainId, { staticNetwork: true, cacheTimeout: -1, batchMaxCount: 1 }));
    this.urls = urls.slice();
    this.timeoutMs = opts.timeoutMs ?? 15000;
    this.restMs = opts.restMs ?? 60000; // a node that failed to answer at all is asked last for this long
    this.restUntil = this.nodes.map(() => 0);
  }

  order() {
    const now = Date.now();
    const all = this.nodes.map((_, i) => i);
    return [...all.filter((i) => this.restUntil[i] <= now), ...all.filter((i) => this.restUntil[i] > now)];
  }

  async _send(payload) {
    const calls = Array.isArray(payload) ? payload : [payload];
    let lastError = null;
    let lastAnswer = null;
    for (const i of this.order()) {
      let answer;
      try {
        answer = await withTimeout(this.nodes[i]._send(payload), this.timeoutMs);
      } catch (e) {
        lastError = e; // no answer at all (HTTP error, timeout, network): rest this node a while
        this.restUntil[i] = Date.now() + this.restMs;
        continue;
      }
      answer = answer.map((r, k) => {
        const call = calls[k] || calls.find((c) => c.id === r.id);
        if (r.error && call && call.method === "eth_sendRawTransaction" && ALREADY_SENT.test(String(r.error.message || ""))) {
          return { id: r.id, result: ethers.keccak256(call.params[0]) };
        }
        return r;
      });
      // an error that is the node's (a limit, a missing method, an older block it does not keep): ask the next node
      if (answer.some((r) => r.error && !chainAnswer(r.error))) {
        lastAnswer = answer;
        continue;
      }
      return answer;
    }
    if (lastAnswer) return lastAnswer;
    throw lastError || new Error("No node answered");
  }

  destroy() {
    for (const n of this.nodes) if (n.destroy) n.destroy();
    super.destroy();
  }
}

// Public nodes used when RPC_URL is left empty, the fullest first. Checked on 2026-12-15 (eth_getLogs over 100, 1,000
// and 5,000 blocks, a state 50,000 blocks old, eth_call): tenderly and quiknode answered all of it on Polygon, tenderly
// on Amoy; drpc reads logs over 100 blocks at most, publicnode refuses older state. Others tried that day were down or
// refused (polygon-rpc.com 401, 1rpc, ankr, nodies, blastapi, omniatech, rpc-amoy.polygon.technology). A public node can
// change its limits any day: a shop that takes real payments puts its own provider's URL first in RPC_URL.
const DEFAULT_RPC = {
  137: ["https://polygon.gateway.tenderly.co", "https://rpc-mainnet.matic.quiknode.pro", "https://polygon.drpc.org", "https://polygon-bor-rpc.publicnode.com"],
  80002: ["https://polygon-amoy.gateway.tenderly.co", "https://polygon-amoy-bor-rpc.publicnode.com", "https://polygon-amoy.drpc.org"],
};

/** The node URLs in an RPC_URL value (commas between them), or, when it is empty, the public nodes for the chain. */
function rpcUrlsFor(value, chainId) {
  const list = String(value || "").split(",").map((s) => s.trim()).filter(Boolean);
  return list.length ? list : (DEFAULT_RPC[Number(chainId)] || []).slice();
}

/** An EIP-1193 view of a provider ({ request }), for the SDK's reads: through a FailoverProvider they move between nodes too. */
function eip1193Of(provider) {
  return { request: ({ method, params }) => provider.send(method, params || []) };
}

/** One provider for one or several node URLs. */
function providerFor(urls, chainId, opts) {
  const list = (Array.isArray(urls) ? urls : String(urls || "").split(",")).map((s) => s.trim()).filter(Boolean);
  if (list.length === 1 && !opts) return new ethers.JsonRpcProvider(list[0], chainId, { staticNetwork: true, cacheTimeout: -1 });
  return new FailoverProvider(list, chainId, opts);
}

module.exports = { FailoverProvider, providerFor, chainAnswer, DEFAULT_RPC, rpcUrlsFor, eip1193Of };
