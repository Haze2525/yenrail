#!/usr/bin/env node
// Put PaySplitter and Subscriptions on Polygon, once, for every shop to use. Run it yourself: it spends POL.
//
//   node scripts/deploy-mainnet.cjs keys          make a deploy-only wallet (key in a file outside the repository) and show its address
//   node scripts/deploy-mainnet.cjs check         show that wallet's POL, the gas this needs now, and what is already deployed
//   node scripts/deploy-mainnet.cjs run           deploy what is missing; prints each address and transaction
//   node scripts/deploy-mainnet.cjs return <address>   send the POL left in the deploy wallet back to your own wallet
//
// Both contracts have no constructor arguments, no owner and nothing that can be changed later. They go through the
// widely deployed deterministic deployment proxy, so each one's address depends only on its bytecode: it is the same
// address as on Amoy, and anyone deploying the same code gets the same address. Deploying twice does nothing.
//
// KEY_FILE (default: yenrail-deployer.key in your home folder), RPC_URL (comma-separated; default: public Polygon nodes),
// CHAIN_ID (default 137; 80002 to try it on Amoy first).
"use strict";
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { ethers } = require("ethers");

const ROOT = path.join(__dirname, "..");
const PROXY = "0x4e59b44847b379578588920cA78FbF26c0B4956C";
const CHAIN = Number(process.env.CHAIN_ID || 137);
const NAMES = { 137: "Polygon", 80002: "Polygon Amoy", 31337: "local chain" };
const RPCS = (process.env.RPC_URL || (CHAIN === 137 ? "https://polygon-bor-rpc.publicnode.com,https://polygon.drpc.org,https://polygon-rpc.com" : CHAIN === 80002 ? "https://polygon-amoy-bor-rpc.publicnode.com,https://polygon-amoy.drpc.org" : "http://127.0.0.1:8545")).split(",");
const KEY_FILE = process.env.KEY_FILE || path.join(os.homedir(), "yenrail-deployer.key");
const CONTRACTS = ["PaySplitter", "Subscriptions"];

const bytecode = (name) => JSON.parse(fs.readFileSync(path.join(ROOT, "artifacts/contracts", name + ".sol", name + ".json"), "utf8")).bytecode;
const addressOf = (name) => ethers.getCreate2Address(PROXY, ethers.ZeroHash, ethers.keccak256(bytecode(name)));

async function provider() {
  for (const url of RPCS) {
    const p = new ethers.JsonRpcProvider(url.trim(), CHAIN, { staticNetwork: true, cacheTimeout: -1 });
    if (await p.getBlockNumber().then(() => true, () => false)) return p;
  }
  throw new Error("Cannot reach a node for chain " + CHAIN + " (set RPC_URL)");
}

function wallet(p) {
  if (!fs.existsSync(KEY_FILE)) throw new Error(`No deploy wallet yet: run \`node scripts/deploy-mainnet.cjs keys\` first (it writes ${KEY_FILE})`);
  return new ethers.Wallet(fs.readFileSync(KEY_FILE, "utf8").trim(), p);
}

/** What is deployed, and the gas the rest needs at today's price. */
async function plan(p) {
  const fees = await p.getFeeData();
  const price = fees.maxFeePerGas || fees.gasPrice;
  const rows = [];
  for (const name of CONTRACTS) {
    const address = addressOf(name);
    const deployed = (await p.getCode(address)) !== "0x";
    const gas = deployed ? 0n : await p.estimateGas({ to: PROXY, data: ethers.concat([ethers.ZeroHash, bytecode(name)]) });
    rows.push({ name, address, deployed, gas });
  }
  const need = rows.reduce((a, r) => a + r.gas, 0n) * price;
  return { rows, price, need: (need * 13n) / 10n }; // 30% for a rising price
}

async function main(argv, log = console.log) {
  const cmd = argv[0] || "check";
  if (!NAMES[CHAIN]) throw new Error("CHAIN_ID must be 137 (Polygon), 80002 (Amoy) or 31337 (local)");
  if (cmd === "keys") {
    if (fs.existsSync(KEY_FILE)) {
      log(`The deploy wallet already exists: ${new ethers.Wallet(fs.readFileSync(KEY_FILE, "utf8").trim()).address}  (${KEY_FILE}, not overwritten)`);
      return;
    }
    const w = ethers.Wallet.createRandom();
    fs.writeFileSync(KEY_FILE, w.privateKey + "\n", { mode: 0o600 });
    log(`Deploy wallet: ${w.address}`);
    log(`Its key is in ${KEY_FILE}. It is for this deployment only: send it a little POL, deploy, then send the rest back.`);
    return;
  }
  const p = await provider();
  const { rows, price, need } = await plan(p);
  log(`${NAMES[CHAIN]} (chain ${CHAIN}), gas price ${Number(ethers.formatUnits(price, "gwei")).toFixed(0)} gwei`);
  for (const r of rows) log(`  ${r.name.padEnd(14)} ${r.address}  ${r.deployed ? "deployed" : `not yet (${r.gas} gas)`}`);
  const w = fs.existsSync(KEY_FILE) ? wallet(p) : null;
  const balance = w ? await p.getBalance(w.address) : 0n;
  if (w) log(`Deploy wallet ${w.address}: ${ethers.formatEther(balance)} POL`);
  if (cmd === "check") {
    if (rows.every((r) => r.deployed)) return log("Everything is deployed.");
    log(`Needed now: about ${Number(ethers.formatEther(need)).toFixed(3)} POL (with room for a rising price).${w ? "" : " Run `keys` first."}`);
    return;
  }
  if (cmd === "run") {
    if (!w) throw new Error("Run `keys` first");
    if (rows.every((r) => r.deployed)) return log("Everything is already deployed. Nothing was sent.");
    if (balance < need) throw new Error(`The deploy wallet holds ${ethers.formatEther(balance)} POL; send it at least ${Number(ethers.formatEther(need)).toFixed(3)} POL on Polygon first`);
    if ((await p.getCode(PROXY)) === "0x") throw new Error("The deterministic deployment proxy is not on this chain");
    for (const r of rows) {
      if (r.deployed) continue;
      const tx = await w.sendTransaction({ to: PROXY, data: ethers.concat([ethers.ZeroHash, bytecode(r.name)]) });
      log(`  ${r.name}: sent ${tx.hash}`);
      const receipt = await tx.wait(CHAIN === 31337 ? 1 : 3);
      if (!receipt || receipt.status !== 1 || (await p.getCode(r.address)) === "0x") throw new Error(`${r.name} did not deploy (transaction ${tx.hash})`);
      log(`  ${r.name}: deployed at ${r.address}`);
    }
    log(`Done. POL left in the deploy wallet: ${ethers.formatEther(await p.getBalance(w.address))}. Send it back with \`return <your address>\`.`);
    return;
  }
  if (cmd === "return") {
    if (!w) throw new Error("Run `keys` first");
    const to = argv[1];
    if (!to || !ethers.isAddress(to)) throw new Error("Give the address to send the POL back to: return 0x…");
    const fees = await p.getFeeData();
    const maxFee = fees.maxFeePerGas || fees.gasPrice;
    const cost = 21000n * maxFee;
    if (balance <= cost) return log("Nothing worth sending back.");
    const tx = await w.sendTransaction({ to: ethers.getAddress(to), value: balance - cost, gasLimit: 21000n, maxFeePerGas: maxFee, maxPriorityFeePerGas: fees.maxPriorityFeePerGas ?? maxFee });
    await tx.wait(1);
    log(`Sent ${ethers.formatEther(balance - cost)} POL to ${to} in ${tx.hash}`);
    return;
  }
  throw new Error("Commands: keys | check | run | return <address>");
}

if (require.main === module) {
  main(process.argv.slice(2)).catch((e) => {
    console.error(e.shortMessage || e.message);
    process.exit(1);
  });
}
module.exports = { main, addressOf };
