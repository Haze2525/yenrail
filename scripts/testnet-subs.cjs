// Subscriptions, end to end, on a real testnet (Polygon Amoy, chain 80002) with the official testnet JPYC:
// the shop's subscription server over HTTP, the buyer's two signatures (a mandate and a permit), a collection each
// period, a plan that runs to its end, and a plan the buyer cancels with one signature (nothing is collected after).
// Periods are 90 seconds here (a test chain allows a minute or more; a mainnet allows a day or more).
//
//   node scripts/testnet-subs.cjs check      the balances
//   node scripts/testnet-subs.cjs run        runs it -> reports/run-testnet-subs.md (about four minutes)
//   node scripts/testnet-subs.cjs local      the same steps on a local chain this script starts (no keys, no faucet)
//
// Keys and faucets: see scripts/testnet-shop.cjs. OPERATOR pays the gas; PAYER needs 80 testnet JPYC and no POL.
const fs = require("node:fs");
const http = require("node:http");
const path = require("node:path");
const { spawn } = require("node:child_process");
const { ethers } = require("ethers");
const { createSubscriptions } = require("../server/subscriptions.cjs");
const { xpubFromPhrase } = require("../server/receiving.cjs");

const ROOT = path.join(__dirname, "..");
const ENV = path.join(ROOT, ".env.testnet");
const STATE = path.join(ROOT, "reports", "testnet-state.json");
const JPYC = "0xE7C3D8C9a439feDe00D2600032D5dB0Be71C3c29";
const PROXY = "0x4e59b44847b379578588920cA78FbF26c0B4956C"; // the deterministic deployment proxy
const RPCS = (process.env.AMOY_RPC || "https://polygon-amoy.gateway.tenderly.co,https://polygon-amoy-bor-rpc.publicnode.com,https://polygon-amoy.drpc.org").split(",");
const INTERVAL = 90;
const yen = (n) => ethers.parseUnits(String(n), 18);
const artifact = (name, dir = "") => JSON.parse(fs.readFileSync(path.join(ROOT, `artifacts/contracts/${dir}${name}.sol/${name}.json`), "utf8"));
const sleep = (ms) => new Promise((ok) => setTimeout(ok, ms));

function loadKeys() {
  if (!fs.existsSync(ENV)) return null;
  const o = {};
  for (const line of fs.readFileSync(ENV, "utf8").split(/\r?\n/)) {
    const m = line.match(/^(\w+)=(0x[0-9a-fA-F]{64})$/);
    if (m) o[m[1]] = m[2];
  }
  return o;
}

async function deployFixed(name, deployer) {
  const a = artifact(name);
  const p = deployer.provider;
  if ((await p.getCode(PROXY)) === "0x") {
    const c = await new ethers.ContractFactory(a.abi, a.bytecode, deployer).deploy();
    await c.waitForDeployment();
    return { address: await c.getAddress(), tx: c.deploymentTransaction().hash };
  }
  const address = ethers.getCreate2Address(PROXY, ethers.ZeroHash, ethers.keccak256(a.bytecode));
  if ((await p.getCode(address)) !== "0x") return { address, tx: null };
  const tx = await deployer.sendTransaction({ to: PROXY, data: ethers.concat([ethers.ZeroHash, a.bytecode]) });
  await tx.wait();
  if ((await p.getCode(address)) === "0x") throw new Error(`${name} did not deploy at ${address}`);
  return { address, tx: tx.hash };
}

/** waitUntil(t): returns once the chain's clock has passed t. On a local chain it moves the clock; on a testnet it waits. */
async function scenario({ provider, chainId, operator, payer, tokenAddress, confirmations, waitUntil, log }) {
  const out = [];
  const say = (k, v) => {
    out.push([k, v]);
    log(`${k.padEnd(40)} ${v}`);
  };
  const state = fs.existsSync(STATE) ? JSON.parse(fs.readFileSync(STATE, "utf8")) : {};
  if (!state.shopPhrase) {
    state.shopPhrase = ethers.Wallet.createRandom().mnemonic.phrase;
    fs.mkdirSync(path.dirname(STATE), { recursive: true });
    fs.writeFileSync(STATE, JSON.stringify(state, null, 1));
  }
  const dep = await deployFixed("Subscriptions", operator);
  say("Subscriptions", dep.address + (dep.tx ? ` (deployed in ${dep.tx})` : " (already there)"));

  const feeRecipient = ethers.Wallet.createRandom().address;
  const seen = [];
  // a store and a receiving key of this run's own, so each run pays to addresses nobody has used
  const mem = new Map();
  const store = { get: (id) => mem.get(id) || null, set: (id, v) => void mem.set(id, v), list: () => [...mem.values()] };
  const subs = createSubscriptions({
    contract: dep.address, token: tokenAddress, tokenName: "JPY Coin", tokenVersion: "1", decimals: 18, chainId, symbol: "JPYC",
    payeeKey: xpubFromPhrase(ethers.Wallet.createRandom().mnemonic.phrase), provider, gasWallet: operator, fee: "1", feeRecipient, confirmations, store,
    onEvent: (type, s, x) => seen.push(type + (x && x.period != null ? `:${x.period}` : "")),
  });
  const server = http.createServer((req, res) => subs.handler(req, res));
  await new Promise((ok) => server.listen(0, "127.0.0.1", ok));
  const base = `http://127.0.0.1:${server.address().port}`;
  const call = async (method, p, body) => {
    const r = await fetch(base + p, { method, headers: { "content-type": "application/json" }, body: body ? JSON.stringify(body) : undefined });
    const j = await r.json();
    if (!r.ok) throw Object.assign(new Error(`${method} ${p}: ${r.status} ${JSON.stringify(j)}`), { code: j.error && j.error.code });
    return j;
  };
  const sign = (t) => payer.signTypedData(t.domain, t.types, t.message);
  const token = new ethers.Contract(tokenAddress, ["function balanceOf(address) view returns (uint256)"], provider);
  const chain = new ethers.Contract(dep.address, ["function states(bytes32) view returns (bool begun,bool cancelled,uint32 next,uint32 collected)"], provider);
  const polBefore = await provider.getBalance(payer.address);
  const before = await token.balanceOf(payer.address);
  try {
    // 1. the buyer's browser: ask what to sign, sign the mandate and the permit, hand both to the shop. No transaction, no gas
    const subscribe = async (plan) => {
      const s = await subs.createPlan(plan);
      const p = await call("POST", "/prepare", { subscriptionId: s.id, payer: payer.address });
      const v = await call("POST", "/begin", { subscriptionId: s.id, mandateSig: await sign(p.mandate), permitSig: await sign(p.permit) });
      if (v.status !== "active") throw new Error("It did not begin: " + JSON.stringify(v));
      return subs.get(s.id);
    };
    const a = await subscribe({ amount: "30", interval: INTERVAL, periods: 2, memo: "Plan A (two periods)" });
    say("plan A begun, first period paid", a.txHash);
    if ((await token.balanceOf(a.payee)) !== yen(29) || (await token.balanceOf(feeRecipient)) !== yen(1)) throw new Error("Plan A's first period did not arrive");
    // the second plan's permit adds to the first's allowance (a permit sets the allowance, it does not add)
    const b = await subscribe({ amount: "20", interval: INTERVAL, periods: 3, memo: "Plan B (cancelled)" });
    say("plan B begun, first period paid", b.txHash);
    if ((await token.balanceOf(b.payee)) !== yen(19)) throw new Error("Plan B's first period did not arrive");

    // 2. nothing is collected twice inside a period
    await subs.tick();
    if ((await token.balanceOf(a.payee)) !== yen(29) || (await token.balanceOf(b.payee)) !== yen(19)) throw new Error("A period was collected twice");
    say("a second round in the same period", "collected nothing");

    // 3. the buyer cancels plan B with one signature (no gas)
    const req = await call("GET", `/subscription/${b.id}/cancel`);
    const forged = await ethers.Wallet.createRandom().signTypedData(req.domain, req.types, req.message);
    const refused = await call("POST", "/cancel", { subscriptionId: b.id, by: payer.address, deadline: req.message.deadline, sig: forged }).then(() => null, (e) => e.code);
    if (refused !== "rejected") throw new Error("A cancellation signed by someone else went through");
    const cancelled = await call("POST", "/cancel", { subscriptionId: b.id, by: payer.address, deadline: req.message.deadline, sig: await sign(req) });
    if (cancelled.status !== "cancelled") throw new Error("Plan B was not cancelled");
    say("plan B cancelled by the buyer's signature", "a forged one was refused first");

    // 4. the next period opens: plan A is collected (its last), plan B is not
    await waitUntil(Number(b.plan.start) + INTERVAL + 2);
    await subs.tick();
    const a2 = await subs.get(a.id);
    if (a2.status !== "completed" || (await token.balanceOf(a.payee)) !== yen(58)) throw new Error("Plan A's second period was not collected: " + (a2.lastError || a2.status));
    say("plan A second period, completed", a2.collected.map((c) => `${c.period}: ${c.txHash}`).join(", "));
    const sb = await chain.states(b.subId);
    if (!sb.cancelled || Number(sb.collected) !== 1 || (await token.balanceOf(b.payee)) !== yen(19)) throw new Error("Plan B was collected after its cancellation");
    const planB = [b.plan.token, b.plan.payer, b.plan.payee, b.plan.amount, b.plan.feeRecipient, b.plan.fee, b.plan.start, b.plan.interval, b.plan.grace, b.plan.periods, b.plan.ref, b.plan.canceller];
    const direct = new ethers.Contract(dep.address, ["function collect((address,address,address,uint256,address,uint256,uint64,uint32,uint32,uint32,bytes32,address) p)", "error IsCancelled()"], operator);
    const why = await direct.collect.staticCall(planB).then(() => "it went through", (e) => (e.revert && e.revert.name) || e.shortMessage || e.message);
    if (why !== "IsCancelled") throw new Error("Collecting plan B straight from the contract: " + why);
    say("plan B after the cancellation", "not collected; the contract refuses with IsCancelled");

    // 5. what moved
    const spent = before - (await token.balanceOf(payer.address));
    if (spent !== yen(80) || (await token.balanceOf(feeRecipient)) !== yen(3)) throw new Error(`The balances do not add up (buyer -${ethers.formatUnits(spent, 18)})`);
    say("balances", "buyer -80, plan A's address +58, plan B's address +19, fee recipient +3");
    say("the buyer's gas", (await provider.getBalance(payer.address)) === polBefore ? "none (the balance of the chain's coin did not move)" : "**it moved**");
    say("events", seen.join(", "));
    const want = ["subscription.begun", "subscription.collected:0", "subscription.begun", "subscription.collected:0", "subscription.cancelled", "subscription.collected:1", "subscription.completed"];
    if (JSON.stringify(seen) !== JSON.stringify(want)) throw new Error("The events differ from what was expected");
  } finally {
    server.close();
  }
  return out;
}

async function main() {
  const cmd = process.argv[2] || "check";
  if (cmd === "local") {
    const port = Number(process.env.CHAIN_PORT || 8558);
    const node = spawn(process.execPath, [path.join(ROOT, "node_modules/hardhat/internal/cli/cli.js"), "node", "--port", String(port)], { cwd: ROOT, stdio: "ignore" });
    try {
      const provider = new ethers.JsonRpcProvider(`http://127.0.0.1:${port}`, 31337, { staticNetwork: true, cacheTimeout: -1 });
      for (let i = 0; i < 60; i++) {
        if (await provider.getBlockNumber().then(() => true, () => false)) break;
        await sleep(500);
      }
      const operator = new ethers.Wallet("0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80", provider);
      const payer = new ethers.Wallet("0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d", provider);
      const mock = artifact("MockToken", "test/");
      const minter = new ethers.NonceManager(new ethers.Wallet("0x5de4111afa1a4b94908f83103eb1f1706367c2e68ca870fc3fb9a804cdab365a", provider));
      const token = await new ethers.ContractFactory(mock.abi, mock.bytecode, minter).deploy();
      await token.waitForDeployment();
      await (await token.mint(payer.address, yen(1000))).wait();
      const waitUntil = async (t) => {
        const now = (await provider.getBlock("latest")).timestamp;
        if (now < t) {
          await provider.send("evm_setNextBlockTimestamp", [t]);
          await provider.send("evm_mine", []);
        }
      };
      await scenario({ provider, chainId: 31337, operator, payer, tokenAddress: await token.getAddress(), confirmations: 1, waitUntil, log: console.log });
      console.log("\nlocal: every step passed");
    } finally {
      node.kill();
    }
    return;
  }
  const keys = loadKeys();
  if (!keys) return console.log("Run `node scripts/testnet.cjs keys` first");
  let provider = null;
  for (const url of RPCS) {
    const p = new ethers.JsonRpcProvider(url, 80002, { staticNetwork: true, cacheTimeout: -1 });
    if (await p.getBlockNumber().then(() => true, () => false)) {
      provider = p;
      break;
    }
  }
  if (!provider) throw new Error("Cannot reach a testnet RPC endpoint (set AMOY_RPC to use another)");
  const operator = new ethers.Wallet(keys.OPERATOR, provider);
  const payer = new ethers.Wallet(keys.PAYER, provider);
  const token = new ethers.Contract(JPYC, ["function balanceOf(address) view returns (uint256)"], provider);
  const pol = await provider.getBalance(operator.address);
  const jpyc = await token.balanceOf(payer.address);
  console.log(`OPERATOR ${operator.address}  POL ${ethers.formatEther(pol)}\nPAYER    ${payer.address}  JPYC ${ethers.formatUnits(jpyc, 18)}`);
  if (cmd !== "run") return;
  if (pol < ethers.parseEther("0.1")) return console.log("\nStopped: OPERATOR (gas wallet) needs at least 0.1 Amoy POL: https://faucet.polygon.technology/");
  if (jpyc < yen(80)) return console.log("\nStopped: PAYER needs at least 80 testnet JPYC: https://faucet.jpyc.co.jp/");
  const waitUntil = async (t) => {
    for (;;) {
      const now = (await provider.getBlock("latest")).timestamp;
      if (now >= t) return;
      await sleep(Math.min(15000, (t - now) * 1000 + 2000));
    }
  };
  const polBefore = await provider.getBalance(operator.address);
  const rows = await scenario({ provider, chainId: 80002, operator, payer, tokenAddress: JPYC, confirmations: 3, waitUntil, log: console.log });
  rows.push(["gas spent by the shop's gas wallet", ethers.formatEther(polBefore - (await provider.getBalance(operator.address))) + " POL"]);
  const md = ["# Subscriptions on Polygon Amoy", "", `Run at ${new Date().toISOString()} by scripts/testnet-subs.cjs. Periods of ${INTERVAL} seconds. Transactions: https://amoy.polygonscan.com/tx/<hash>`, "", "| Step | Result |", "|---|---|", ...rows.map(([k, v]) => `| ${k} | ${v} |`), ""].join("\n");
  fs.writeFileSync(path.join(ROOT, "reports", "run-testnet-subs.md"), md);
  console.log("\nwrote reports/run-testnet-subs.md");
}

main().catch((e) => {
  console.error(String(e.shortMessage || e.message || e).slice(0, 600));
  process.exit(1);
});
