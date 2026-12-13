// The marketplace server's clients in each language (examples/market/*), against `yenrail market` on a local chain.
// Each runs scripts/market-clients/check.* : a sign-in for a page, a deal (and its retry, and a refused change),
// reading it back, cancelling it, the events, a wrong key, and webhook signatures (good, two secrets, forged, stale).
//
//   node scripts/e2e-market-clients.cjs [node] [python] [php] [ruby] [java] [go] [csharp]
//
// node and java run here; the others in Docker. A language whose image is not on this machine is reported as
// skipped (nothing is downloaded): docker pull golang:1.23-alpine / mcr.microsoft.com/dotnet/sdk:8.0 first to run them.
"use strict";
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawn, spawnSync } = require("node:child_process");
const { ethers } = require("ethers");
const { signWebhook } = require("../server/shop-api.cjs");

const ROOT = path.join(__dirname, "..");
const CHECKS = path.join(__dirname, "market-clients");
const CLIENTS = path.join(ROOT, "examples", "market");
const CHAIN_PORT = 8571;
const PORT = 18795;
const KEY = "e2e-market-api-key-0123456789";
const SECRET = "e2e-market-hook-secret-0123456789";
// public test keys of the local chain
const KEYS = ["0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80", "0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d", "0x5de4111afa1a4b94908f83103eb1f1706367c2e68ca870fc3fb9a804cdab365a"];
const unix = (p) => p.replace(/\\/g, "/");
const sleep = (ms) => new Promise((ok) => setTimeout(ok, ms));

const LANGS = {
  node: { local: () => [process.execPath, [path.join(CHECKS, "check.mjs")]] },
  python: { image: "python:3.12-slim", dir: "python", cmd: ["python", "/check/check.py"] },
  php: { image: "php:8.3-cli-alpine", dir: "php", cmd: ["php", "/check/check.php"] },
  ruby: { image: "yenrail-rails:8", dir: "ruby", cmd: ["ruby", "/check/check.rb"] },
  java: {
    local: () => {
      const out = fs.mkdtempSync(path.join(os.tmpdir(), "ep-java-"));
      const c = spawnSync("javac", ["-d", out, path.join(CLIENTS, "java", "YenrailMarket.java"), path.join(CHECKS, "Check.java")], { encoding: "utf8" });
      if (c.status !== 0) throw new Error("javac: " + c.stderr);
      return ["java", ["-cp", out, "Check"]];
    },
    needs: "javac",
  },
  go: { image: "golang:1.23-alpine", dir: "go", checkDir: "go", cmd: ["sh", "-c", "cp -r /check /w && cd /w && go run ."] },
  csharp: { image: "mcr.microsoft.com/dotnet/sdk:8.0", dir: "csharp", checkDir: "csharp", cmd: ["sh", "-c", "cp -r /check /w && cd /w && dotnet run -v q 2>&1 | tail -n 5"] },
};
const PICK = process.argv.slice(2).filter((a) => LANGS[a]);
const NAMES = PICK.length ? PICK : Object.keys(LANGS);

function run(cmd, args, env) {
  const r = spawnSync(cmd, args, { encoding: "utf8", env: Object.assign({}, process.env, { MSYS_NO_PATHCONV: "1" }, env || {}), maxBuffer: 1 << 26, timeout: 600000 });
  return { ok: r.status === 0, out: ((r.stdout || "") + (r.stderr || "")).trim() };
}
const hasImage = (img) => run("docker", ["images", "-q", img]).out !== "";
const hasCommand = (c) => run(c, ["-version"]).ok || run(c, ["--version"]).ok;

async function main() {
  const procs = [];
  const results = [];
  try {
    procs.push(spawn(process.execPath, [path.join(ROOT, "node_modules/hardhat/internal/cli/cli.js"), "node", "--port", String(CHAIN_PORT)], { cwd: ROOT, stdio: "ignore" }));
    const provider = new ethers.JsonRpcProvider(`http://127.0.0.1:${CHAIN_PORT}`, 31337, { staticNetwork: true, cacheTimeout: -1 });
    for (let i = 0; ; i++) {
      try { await provider.send("eth_chainId", []); break; } catch (e) { if (i > 120) throw new Error("the local chain did not start"); await sleep(500); }
    }
    const owner = new ethers.Wallet(KEYS[0], provider);
    const art = (p) => JSON.parse(fs.readFileSync(path.join(ROOT, "artifacts/contracts", p), "utf8"));
    const T = art("test/MockToken.sol/MockToken.json");
    const S = art("ServiceEscrow.sol/ServiceEscrow.json");
    const token = await new ethers.ContractFactory(T.abi, T.bytecode, owner).deploy();
    await token.waitForDeployment();
    const escrow = await new ethers.ContractFactory(S.abi, S.bytecode, owner).deploy(token.target, ethers.parseUnits("1000000", 18), ethers.ZeroAddress, 0);
    await escrow.waitForDeployment();

    const server = spawn(process.execPath, [path.join(ROOT, "bin/yenrail.cjs"), "market"], {
      cwd: ROOT,
      env: Object.assign({}, process.env, {
        RPC_URL: `http://127.0.0.1:${CHAIN_PORT}`, CHAIN_ID: "31337", PORT: String(PORT), HOST: "0.0.0.0", STORE: "memory:", API_KEY: KEY,
        GAS_WALLET_KEY: KEYS[0], ESCROW: escrow.target, TOKEN: token.target, TOKEN_NAME: "JPY Coin", TOKEN_VERSION: "1", DECIMALS: "18",
        FEE_RATE: "1", FEE_FIXED: "1", FEE_RECIPIENT: owner.address, CONFIRMATIONS: "0", POLL_MS: "1000",
      }),
      stdio: ["ignore", "ignore", "pipe"],
    });
    let serverLog = "";
    server.stderr.on("data", (b) => (serverLog += b));
    procs.push(server);
    const base = `http://127.0.0.1:${PORT}`;
    for (let i = 0; ; i++) {
      try { if ((await fetch(base + "/healthz")).ok) break; } catch (e) { /* not yet */ }
      if (i > 120) throw new Error("the market server did not start:\n" + serverLog);
      await sleep(500);
    }
    // two users with wallets, as their pages would register them
    const call = async (method, p, body, auth) => {
      const r = await fetch(base + p, { method, headers: { "content-type": "application/json", authorization: "Bearer " + auth }, body: body ? JSON.stringify(body) : undefined });
      const j = await r.json();
      if (!r.ok) throw new Error(p + ": " + JSON.stringify(j));
      return j;
    };
    for (const [userId, key] of [["buyer-1", KEYS[1]], ["seller-1", KEYS[2]]]) {
      const w = new ethers.Wallet(key);
      const { token: s } = await call("POST", "/v1/sessions", { userId }, KEY);
      const { message } = await call("POST", "/me/wallet/challenge", {}, s);
      await call("POST", "/me/wallet", { address: w.address, signature: await w.signMessage(message) }, s);
    }
    const body = JSON.stringify({ id: "evt_" + "0".repeat(32), type: "deal.funded", data: { id: "md_x" } });
    const now = Math.floor(Date.now() / 1000);
    const envFor = (lang, host) => ({
      BASE: `http://${host}:${PORT}`, KEY, PAYER: "buyer-1", PAYEE: "seller-1", ORDER: "order-" + lang,
      BODY: body, HEADER: signWebhook(body, SECRET, now), OLD_HEADER: signWebhook(body, SECRET, now - 1000), SECRET,
    });

    for (const name of NAMES) {
      const L = LANGS[name];
      let r;
      if (L.local) {
        if (L.needs && !hasCommand(L.needs)) { results.push([name, "skipped", L.needs + " is not installed"]); continue; }
        const [cmd, args] = L.local();
        r = run(cmd, args, envFor(name, "127.0.0.1"));
      } else {
        if (!hasImage(L.image)) { results.push([name, "skipped", `${L.image} is not on this machine (docker pull ${L.image})`]); continue; }
        const env = envFor(name, "host.docker.internal");
        const args = ["run", "--rm", "--add-host", "host.docker.internal:host-gateway",
          "-v", unix(path.join(CLIENTS, L.dir)) + ":/client:ro", "-v", unix(L.checkDir ? path.join(CHECKS, L.checkDir) : CHECKS) + ":/check:ro"];
        for (const [k, v] of Object.entries(env)) args.push("-e", `${k}=${v}`);
        r = run("docker", args.concat([L.image], L.cmd));
      }
      results.push([name, r.ok && /client ok/.test(r.out) ? "ok" : "FAILED", r.out.split("\n").slice(-3).join(" | ")]);
    }
  } finally {
    for (const p of procs) p.kill();
  }
  for (const [n, s, m] of results) console.log(`${n.padEnd(7)} ${s.padEnd(8)} ${m}`);
  if (results.some((x) => x[1] === "FAILED")) process.exit(1);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
