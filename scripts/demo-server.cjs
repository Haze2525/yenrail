// Local demo: starts a throwaway chain (Hardhat), deploys the escrow and a mock token, and serves a sample site.
// No real funds and no testnet. Everything is gone when it stops.
//   node scripts/demo-server.cjs   →  http://localhost:4173
const http = require("node:http");
const fs = require("node:fs");
const path = require("node:path");
const { spawn, spawnSync } = require("node:child_process");
const { ethers } = require("ethers");
const Yenrail = require("../sdk/yenrail.js");

const ROOT = path.join(__dirname, "..");
const PORT = Number(process.env.PORT || 4173);
const HOST = process.env.HOST || "127.0.0.1"; // to open it from a phone use HOST=0.0.0.0 (same Wi-Fi only)
const AMOY_RPCS = ["https://polygon-amoy.gateway.tenderly.co", "https://polygon-amoy-bor-rpc.publicnode.com", "https://polygon-amoy.drpc.org"];
const POLYGON_RPCS = [process.env.POLYGON_RPC, "https://polygon.gateway.tenderly.co", "https://polygon.drpc.org"].filter(Boolean);
const CHAIN_PORT = Number(process.env.CHAIN_PORT || 8546);
const RPC = `http://127.0.0.1:${CHAIN_PORT}`;
const HARDHAT = path.join(ROOT, "node_modules", "hardhat", "internal", "cli", "cli.js");

const rpc = async (method, params = []) => {
  const res = await fetch(RPC, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) });
  return res.json();
};

async function main() {
  spawnSync(process.execPath, [HARDHAT, "compile"], { cwd: ROOT, stdio: "inherit" });
  const chain = spawn(process.execPath, [HARDHAT, "node", "--port", String(CHAIN_PORT)], { cwd: ROOT, stdio: "ignore" });
  const stop = () => chain.kill();
  process.on("exit", stop);
  process.on("SIGINT", () => process.exit(0));
  process.on("SIGTERM", () => process.exit(0));

  for (let i = 0; ; i++) {
    try {
      await rpc("eth_chainId");
      break;
    } catch (e) {
      if (i > 100) throw new Error("The local chain did not start");
      await new Promise((r) => setTimeout(r, 300));
    }
  }

  const provider = new ethers.JsonRpcProvider(RPC, undefined, { cacheTimeout: -1 });
  const allAccounts = await provider.send("eth_accounts", []);
  const accounts = allAccounts.slice(0, 3);
  const relayerAddress = allAccounts[5]; // the relayer account (never holds users' funds)
  const deployer = await provider.getSigner(9);
  const artifact = (name, dir = "") => JSON.parse(fs.readFileSync(path.join(ROOT, "artifacts", "contracts", dir, `${name}.sol`, `${name}.json`), "utf8"));
  const deploy = async (a, ...args) => {
    const c = await new ethers.ContractFactory(a.abi, a.bytecode, deployer).deploy(...args);
    await c.waitForDeployment();
    return c;
  };
  const token = await deploy(artifact("MockToken", "test"));
  const escrow = await deploy(artifact("ServiceEscrow"), await token.getAddress(), ethers.parseUnits("100000", 18), ethers.ZeroAddress, 0);
  await (await token.mint(accounts[0], ethers.parseUnits("100000", 18))).wait();

  const config = {
    chainId: Number((await provider.getNetwork()).chainId),
    contract: await escrow.getAddress(),
    token: await token.getAddress(),
    accounts: { payer: accounts[0], payee: accounts[1], platform: accounts[2], relayer: relayerAddress },
  };

  // Relayer: delivers users' signed calls, for an allowlist of targets and functions, and pays the gas. It cannot change a call (the signature would not match).
  const iface = new ethers.Interface(artifact("ServiceEscrow").abi);
  const allowed = new Set(["openWithSignatures", "openWithAllowance", "actBySig", "releaseAfterReview", "pushFees", "pushPayout"].map((n) => iface.getFunction(n).selector));
  const cancelAuth = ethers.id("cancelAuthorization(address,bytes32,uint8,bytes32,bytes32)").slice(0, 10);
  let queue = Promise.resolve();
  const relayTx = ({ to, data }) => {
    const sel = String(data).slice(0, 10).toLowerCase();
    const okEscrow = String(to).toLowerCase() === config.contract.toLowerCase() && allowed.has(sel);
    const okToken = String(to).toLowerCase() === config.token.toLowerCase() && sel === cancelAuth;
    if (!okEscrow && !okToken) throw new Error("This target or call is not relayed");
    // one transaction at a time
    const run = queue.then(async () => {
      await provider.send("eth_call", [{ from: relayerAddress, to, data }, "latest"]);
      return provider.send("eth_sendTransaction", [{ from: relayerAddress, to, data }]);
    });
    queue = run.catch(() => {});
    return run;
  };

  // The sample site's server side: it owns the orders and checks on chain any deal id the browser reports
  const reader = Yenrail({ contract: config.contract, token: config.token, chainId: config.chainId, rpcUrl: RPC });
  const orders = new Map();
  let orderSeq = 0;

  const types = { ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".json": "application/json; charset=utf-8" };
  const send = (res, status, body, type) => {
    res.writeHead(status, { "content-type": type || types[".json"], "cache-control": "no-store" });
    res.end(typeof body === "string" || Buffer.isBuffer(body) ? body : JSON.stringify(body));
  };
  const readBody = (req) =>
    new Promise((resolve) => {
      let raw = "";
      req.on("data", (c) => (raw += c));
      req.on("end", () => resolve(raw));
    });

  http
    .createServer(async (req, res) => {
      try {
        const url = new URL(req.url, "http://localhost");
        if (req.method === "POST" && url.pathname === "/rpc") {
          const r = await fetch(RPC, { method: "POST", headers: { "content-type": "application/json" }, body: await readBody(req) });
          return send(res, 200, await r.text());
        }
        if (url.pathname === "/config.json") return send(res, 200, config);
        if (req.method === "POST" && url.pathname === "/relay") {
          try {
            return send(res, 200, { txHash: await relayTx(JSON.parse((await readBody(req)) || "{}")) });
          } catch (e) {
            return send(res, 400, { error: String((e && e.message) || e), data: e && e.info && e.info.error && e.info.error.data });
          }
        }
        if (req.method === "POST" && url.pathname === "/api/orders") {
          // the server sets the amount and the fee (an amount sent by the browser is never trusted)
          const price = 10000;
          const fee = Math.round(price * 0.05); // 5% fee, no fixed part
          const order = {
            orderId: `order-${++orderSeq}-${Date.now().toString(36)}`,
            title: "30-second narration",
            payee: config.accounts.payee,
            amount: String(price), fee: String(fee), feeRecipient: config.accounts.platform,
            deliverInDays: 14, reviewDays: 14, revisionDays: 7, rejects: 2,
            paid: false, dealId: null,
          };
          orders.set(order.orderId, order);
          return send(res, 200, order);
        }
        if (req.method === "POST" && url.pathname === "/api/confirm") {
          const { orderId, dealId } = JSON.parse((await readBody(req)) || "{}");
          const order = orders.get(orderId);
          if (!order) return send(res, 404, { ok: false, problems: ["unknown_order"] });
          const result = await reader.verify({ dealId, orderId, payee: order.payee, amount: order.amount, fee: order.fee, feeRecipient: order.feeRecipient });
          if (result.ok) Object.assign(order, { paid: true, dealId: String(dealId) });
          return send(res, 200, { ok: result.ok, problems: result.problems, order });
        }
        // Wallet signature test (open it in a wallet app's browser on a phone). This server proxies the testnet reads
        if (req.method === "POST" && url.pathname === "/amoy-rpc") {
          const body = await readBody(req);
          for (const u of AMOY_RPCS) {
            try {
              const r = await fetch(u, { method: "POST", headers: { "content-type": "application/json" }, body });
              if (r.ok) return send(res, 200, await r.text());
            } catch (e) {
              /* try the next endpoint */
            }
          }
          return send(res, 502, { error: "Cannot reach a testnet endpoint" });
        }
        // Polygon mainnet reads for the WalletConnect signature test (read-only: eth_call, eth_chainId, eth_getBlockByNumber)
        if (req.method === "POST" && url.pathname === "/polygon-rpc") {
          const body = await readBody(req);
          let method = "";
          try {
            method = JSON.parse(body).method;
          } catch (e) {
            /* not JSON */
          }
          if (!["eth_call", "eth_chainId", "eth_getBlockByNumber", "eth_blockNumber"].includes(method)) return send(res, 400, { error: { message: "read-only proxy" } });
          for (const u of POLYGON_RPCS) {
            try {
              const r = await fetch(u, { method: "POST", headers: { "content-type": "application/json" }, body });
              if (r.ok) return send(res, 200, await r.text());
            } catch (e) {
              /* try the next endpoint */
            }
          }
          return send(res, 502, { error: { message: "Cannot reach a Polygon endpoint" } });
        }
        if (req.method === "POST" && url.pathname === "/sign-test-result") {
          const line = JSON.stringify({ at: new Date().toISOString(), ...JSON.parse((await readBody(req)) || "{}") });
          fs.appendFileSync(path.join(ROOT, "reports", "sign-test.jsonl"), line + String.fromCharCode(10));
          return send(res, 200, { ok: true });
        }
        const file = url.pathname === "/" ? "demo/index.html" : url.pathname === "/sign-test" ? "demo/sign-test.html" : url.pathname === "/yenrail.js" ? "sdk/yenrail.js" : null;
        if (file) return send(res, 200, fs.readFileSync(path.join(ROOT, file)), types[path.extname(file)]);
        send(res, 404, { error: "not found" });
      } catch (e) {
        send(res, 500, { error: String((e && e.message) || e) });
      }
    })
    .listen(PORT, HOST, () => {
      console.log(`escrow demo: http://localhost:${PORT}  (chain ${RPC})`);
      if (HOST === "0.0.0.0") {
        for (const list of Object.values(require("node:os").networkInterfaces())) for (const n of list || []) if (n.family === "IPv4" && !n.internal) console.log(`  from a phone: http://${n.address}:${PORT}/sign-test`);
      }
    });
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
