// The shop checkout, end to end, on a real testnet (Polygon Amoy, chain 80002) with the official testnet JPYC:
// deploy PaySplitter and Subscriptions at their fixed addresses, start the standalone server, make an invoice over
// HTTP, pay it with one signature, read it back, print the receipt, refund half with the order address's own key.
//
//   node scripts/testnet.cjs keys            (once) testnet-only keys in .env.testnet
//   by hand: Amoy POL to OPERATOR (https://faucet.polygon.technology/, a person must pass its bot check),
//            testnet JPYC to PAYER (https://faucet.jpyc.co.jp/)
//   node scripts/testnet-shop.cjs check      the balances
//   node scripts/testnet-shop.cjs run        runs it -> reports/run-testnet-shop.md
//   node scripts/testnet-shop.cjs local      the same steps on a local chain this script starts (no keys, no faucet)
//
// OPERATOR pays the gas and never holds tokens. The shop's money goes to an address made from a recovery phrase that
// this script creates for the run and keeps in reports/testnet-state.json (git-ignored): testnet only.
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawn } = require("node:child_process");
const { ethers } = require("ethers");
const { createStandalone } = require("../server/standalone.cjs");
const { xpubFromPhrase } = require("../server/receiving.cjs");
const refundScript = require("./refund.cjs");

const ROOT = path.join(__dirname, "..");
const ENV = path.join(ROOT, ".env.testnet");
const STATE = path.join(ROOT, "reports", "testnet-state.json");
const JPYC = "0xE7C3D8C9a439feDe00D2600032D5dB0Be71C3c29";
const PROXY = "0x4e59b44847b379578588920cA78FbF26c0B4956C"; // the deterministic deployment proxy
const RPCS = (process.env.AMOY_RPC || "https://polygon-amoy.gateway.tenderly.co,https://polygon-amoy-bor-rpc.publicnode.com,https://polygon-amoy.drpc.org").split(",");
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

/** A contract with no constructor arguments, at the address its bytecode alone decides (or deployed plainly where the proxy is missing). */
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

async function scenario({ provider, chainId, operator, payer, tokenAddress, confirmations, explorer, log }) {
  const out = [];
  const say = (k, v) => {
    out.push([k, v]);
    log(`${k.padEnd(34)} ${v}`);
  };
  const state = fs.existsSync(STATE) ? JSON.parse(fs.readFileSync(STATE, "utf8")) : {};
  if (!state.shopPhrase) {
    state.shopPhrase = ethers.Wallet.createRandom().mnemonic.phrase;
    fs.mkdirSync(path.dirname(STATE), { recursive: true });
    fs.writeFileSync(STATE, JSON.stringify(state, null, 1));
  }
  const splitter = await deployFixed("PaySplitter", operator);
  say("PaySplitter", splitter.address + (splitter.tx ? ` (deployed in ${splitter.tx})` : " (already there)"));
  const subs = await deployFixed("Subscriptions", operator);
  say("Subscriptions", subs.address + (subs.tx ? ` (deployed in ${subs.tx})` : " (already there)"));

  const apiKey = "testnet-" + ethers.hexlify(ethers.randomBytes(16)).slice(2);
  const feeRecipient = ethers.Wallet.createRandom().address;
  const server = await createStandalone({
    CHAIN_ID: String(chainId), API_KEY: apiKey, PORT: "0", STORE: "memory:", PAYEE_XPUB: xpubFromPhrase(state.shopPhrase),
    TOKEN: tokenAddress, TOKEN_NAME: "JPY Coin", TOKEN_VERSION: "1", DECIMALS: "18",
    SPLITTER: splitter.address, FEE: "1", FEE_RECIPIENT: feeRecipient, CONFIRMATIONS: String(confirmations), EXPLORER: explorer || "",
    SHOP_NAME: "Testnet shop", ISSUER_NAME: "Testnet shop", ISSUER_REGISTRATION_NUMBER: "T0000000000000", PAY_ORIGINS: "*", FROM_BLOCK: String(await provider.getBlockNumber()),
  }, { provider, gasWallet: operator, log: () => {}, exit: false });
  const base = `http://127.0.0.1:${await server.start()}`;
  const api = async (method, p, body, headers = {}) => {
    const r = await fetch(base + "/pay/v1" + p, { method, headers: Object.assign({ authorization: "Bearer " + apiKey, "content-type": "application/json" }, headers), body: body ? JSON.stringify(body) : undefined });
    const j = await r.json();
    if (!r.ok) throw new Error(`${method} ${p}: ${r.status} ${JSON.stringify(j)}`);
    return j;
  };
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "yenrail-testnet-"));
  try {
    const token = new ethers.Contract(tokenAddress, ["function balanceOf(address) view returns (uint256)"], provider);
    const before = await token.balanceOf(payer.address);

    // 1. the shop's own server asks for an invoice (twice with one key: still one invoice)
    const inv = await api("POST", "/invoices", { amount: "1200", orderId: "testnet-1", memo: "Voice pack", taxRate: 10 }, { "idempotency-key": "testnet-1" });
    const again = await api("POST", "/invoices", { amount: "1200", orderId: "testnet-1", memo: "Voice pack", taxRate: 10 }, { "idempotency-key": "testnet-1" });
    if (again.id !== inv.id) throw new Error("The retry made a second invoice");
    say("invoice", inv.id);

    // 2. the buyer's browser: read the invoice, sign once, hand the signature to the server. The buyer sends no transaction
    const v = await (await fetch(`${base}/pay/invoice/${inv.id}`)).json();
    say("paid to (the order's own address)", v.payee);
    const validBefore = (await provider.getBlock("latest")).timestamp + 3600;
    const nonce = ethers.keccak256(ethers.AbiCoder.defaultAbiCoder().encode(["address", "bytes32", "address", "uint256"], [v.payee, ethers.id(inv.id), v.feeRecipient, yen(v.fee)]));
    const AUTH = [{ name: "from", type: "address" }, { name: "to", type: "address" }, { name: "value", type: "uint256" }, { name: "validAfter", type: "uint256" }, { name: "validBefore", type: "uint256" }, { name: "nonce", type: "bytes32" }];
    const sig = ethers.Signature.from(await payer.signTypedData({ name: v.tokenName, version: v.tokenVersion, chainId: v.chainId, verifyingContract: v.token }, { ReceiveWithAuthorization: AUTH }, { from: payer.address, to: v.splitter, value: yen(v.amount), validAfter: 0, validBefore, nonce }));
    const paid = await (await fetch(`${base}/pay/submit`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ invoiceId: inv.id, payer: payer.address, validBefore: String(validBefore), sig: { v: sig.v, r: sig.r, s: sig.s } }) })).json();
    if (paid.status !== "paid") throw new Error("The payment did not go through: " + JSON.stringify(paid));
    say("payment", paid.txHash);

    // 3. what the chain shows, and what the API says
    const got = await token.balanceOf(v.payee);
    if (got !== yen(1199) || (await token.balanceOf(feeRecipient)) !== yen(1) || before - (await token.balanceOf(payer.address)) !== yen(1200)) throw new Error("The balances do not add up");
    say("balances", "buyer -1200, the order's address +1199, fee recipient +1");
    const p = await api("GET", "/payments/" + inv.id);
    if (p.status !== "paid" || p.net !== "1199" || p.payer !== payer.address) throw new Error("The API disagrees with the chain");
    const receipt = await api("GET", `/payments/${inv.id}/receipt`);
    say("receipt", `${receipt.kind}, ${receipt.date}, tax ${receipt.tax.map((t) => `${t.rate}%: ${t.tax}`).join(", ")}`);
    const verify = await api("GET", "/verify");
    if (verify.problems.length) throw new Error("The store and the chain disagree: " + JSON.stringify(verify.problems));
    say("store against the chain", `checked ${verify.checked}, no problems`);

    // 4. a refund, signed on "the owner's machine" by the key of the order's address; the server only prepared it
    fs.writeFileSync(path.join(dir, "api.txt"), apiKey);
    fs.writeFileSync(path.join(dir, "phrase.txt"), state.shopPhrase);
    const refund = await refundScript.main(["--api", base + "/pay", "--key-file", path.join(dir, "api.txt"), "--payment", inv.id, "--amount", "500", "--reason", "Testnet refund", "--phrase", path.join(dir, "phrase.txt")], { fetch, log: () => {} });
    if (refund.status !== "refunded" || before - (await token.balanceOf(payer.address)) !== yen(700)) throw new Error("The refund did not arrive");
    say("refund of 500", refund.txHash);
    const events = await api("GET", "/events?limit=100");
    say("events", events.data.map((e) => e.type).reverse().join(", "));
    const health = await api("GET", "/health");
    say("health", `ok ${health.ok}, block ${health.rpc.block}, gas wallet ${health.gas.balance}`);
  } finally {
    await server.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
  return out;
}

async function main() {
  const cmd = process.argv[2] || "check";
  if (cmd === "local") {
    // a local chain started here, with its public test keys and a mock JPYC
    const port = Number(process.env.CHAIN_PORT || 8557);
    const node = spawn(process.execPath, [path.join(ROOT, "node_modules/hardhat/internal/cli/cli.js"), "node", "--port", String(port)], { cwd: ROOT, stdio: "ignore" });
    try {
      const provider = new ethers.JsonRpcProvider(`http://127.0.0.1:${port}`, 31337, { staticNetwork: true, cacheTimeout: -1 }); // no cache: two transactions in a row must each read a fresh count
      for (let i = 0; i < 60; i++) {
        if (await provider.getBlockNumber().then(() => true, () => false)) break;
        await sleep(500);
      }
      const operator = new ethers.Wallet("0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80", provider);
      const payer = new ethers.Wallet("0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d", provider);
      const mock = artifact("MockToken", "test/");
      // a third key deploys and mints, so the operator's own transactions start from a count nobody else has moved
      const minter = new ethers.NonceManager(new ethers.Wallet("0x5de4111afa1a4b94908f83103eb1f1706367c2e68ca870fc3fb9a804cdab365a", provider));
      const token = await new ethers.ContractFactory(mock.abi, mock.bytecode, minter).deploy();
      await token.waitForDeployment();
      await (await token.mint(payer.address, yen(20000))).wait();
      await scenario({ provider, chainId: 31337, operator, payer, tokenAddress: await token.getAddress(), confirmations: 1, explorer: "", log: console.log });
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
  if (pol < ethers.parseEther("0.2")) return console.log("\nStopped: OPERATOR (gas wallet and deployer) needs at least 0.2 Amoy POL: https://faucet.polygon.technology/");
  if (jpyc < yen(1200)) return console.log("\nStopped: PAYER needs at least 1,200 testnet JPYC: https://faucet.jpyc.co.jp/");
  const rows = await scenario({ provider, chainId: 80002, operator, payer, tokenAddress: JPYC, confirmations: 3, explorer: "https://amoy.polygonscan.com/tx/", log: console.log });
  const md = ["# The shop checkout on Polygon Amoy", "", `Run at ${new Date().toISOString()} by scripts/testnet-shop.cjs. Transactions: https://amoy.polygonscan.com/tx/<hash>`, "", "| Step | Result |", "|---|---|", ...rows.map(([k, v]) => `| ${k} | ${v} |`), ""].join("\n");
  fs.writeFileSync(path.join(ROOT, "reports", "run-testnet-shop.md"), md);
  console.log("\nwrote reports/run-testnet-shop.md");
}

main().catch((e) => {
  console.error(String(e.shortMessage || e.message || e).slice(0, 600));
  process.exit(1);
});
