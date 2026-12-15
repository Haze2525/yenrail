// Deploys to a real testnet (Polygon Amoy, chain 80002) and runs deals with the official testnet JPYC (same address as mainnet).
//   1. node scripts/testnet.cjs keys      creates four testnet-only keys in .env.testnet (git-ignored) and prints the addresses
//   2. by hand: send Amoy POL to the operator (the relayer) and testnet JPYC to the payer
//        POL: https://faucet.polygon.technology/ (has a bot check, so a person must do it)
//        JPYC: https://faucet.jpyc.co.jp/ (connects a wallet: import the payer key, or forward the tokens to the payer)
//   3. node scripts/testnet.cjs check     shows the balances
//   4. node scripts/testnet.cjs run       deploys (first time only) and runs the deals -> reports/run-testnet.md
// Set AMOY_RPC to use another endpoint (the default public ones are slow when busy)
const fs = require("node:fs");
const path = require("node:path");
const { ethers } = require("ethers");
const Yenrail = require("../sdk/yenrail.js");
const { createRelay } = require("../server/relay.cjs");

const ROOT = path.join(__dirname, "..");
const ENV = path.join(ROOT, ".env.testnet");
const STATE = path.join(ROOT, "reports", "testnet-state.json");
const JPYC = "0xE7C3D8C9a439feDe00D2600032D5dB0Be71C3c29";
const CHAIN = 80002;
const RPCS = (process.env.AMOY_RPC || "https://polygon-amoy.gateway.tenderly.co,https://polygon-amoy-bor-rpc.publicnode.com,https://polygon-amoy.drpc.org").split(",");
const yen = (n) => ethers.parseUnits(String(n), 18);
// DEAL_AMOUNT sets the size of each deal (default 1000), for a payer that holds less. The fee is 5% of it
const AMOUNT = Number(process.env.DEAL_AMOUNT || 1000);
const FEE = AMOUNT / 20;
if (!Number.isInteger(AMOUNT) || AMOUNT < 20 || !Number.isInteger(FEE)) throw new Error("DEAL_AMOUNT must be a whole number and a multiple of 20");
const NEED = 3 * (AMOUNT + FEE);

function loadKeys() {
  if (!fs.existsSync(ENV)) return null;
  const o = {};
  for (const line of fs.readFileSync(ENV, "utf8").split(/\r?\n/)) {
    const m = line.match(/^(\w+)=(0x[0-9a-fA-F]{64})$/);
    if (m) o[m[1]] = m[2];
  }
  return o;
}

async function provider() {
  for (const url of RPCS) {
    try {
      const p = new ethers.JsonRpcProvider(url, CHAIN, { staticNetwork: true });
      await p.getBlockNumber();
      return p;
    } catch (e) {
      /* try the next endpoint */
    }
  }
  throw new Error("Cannot reach a testnet RPC endpoint (set AMOY_RPC to use another)");
}

async function main() {
  const cmd = process.argv[2] || "check";
  if (cmd === "keys") {
    if (fs.existsSync(ENV)) return console.log(".env.testnet already exists (not overwritten)");
    const lines = ["# Testnet-only keys (Polygon Amoy). Never fund these on a mainnet. Git-ignored."];
    for (const k of ["OPERATOR", "PAYER", "PAYEE", "PAYER2"]) lines.push(`${k}=${ethers.Wallet.createRandom().privateKey}`);
    fs.writeFileSync(ENV, lines.join("\n") + "\n");
  }
  const keys = loadKeys();
  if (!keys) return console.log("Run `node scripts/testnet.cjs keys` first");
  const p = await provider();
  const w = Object.fromEntries(Object.entries(keys).map(([k, v]) => [k, new ethers.Wallet(v, p)]));
  const token = new ethers.Contract(JPYC, ["function balanceOf(address) view returns (uint256)", "function transfer(address,uint256) returns (bool)"], w.PAYER);
  const show = async () => {
    for (const [k, s] of Object.entries(w)) console.log(`${k.padEnd(8)} ${s.address}  POL ${ethers.formatEther(await p.getBalance(s.address))}  JPYC ${ethers.formatUnits(await token.balanceOf(s.address), 18)}`);
  };
  await show();
  if (cmd !== "run") return;

  if ((await p.getBalance(w.OPERATOR.address)) < ethers.parseEther("0.2")) return console.log("\nStopped: OPERATOR (relayer and deployer) needs at least 0.2 Amoy POL");
  if ((await token.balanceOf(w.PAYER.address)) < yen(NEED)) return console.log(`\nStopped: PAYER needs at least ${NEED} testnet JPYC (three deals of ${AMOUNT} + ${FEE}; set DEAL_AMOUNT for smaller ones)`);

  // deploy (first time only)
  let state = fs.existsSync(STATE) ? JSON.parse(fs.readFileSync(STATE, "utf8")) : {};
  if (!state.escrow) {
    const a = JSON.parse(fs.readFileSync(path.join(ROOT, "artifacts/contracts/ServiceEscrow.sol/ServiceEscrow.json"), "utf8"));
    const c = await new ethers.ContractFactory(a.abi, a.bytecode, w.OPERATOR).deploy(JPYC, yen(30000), ethers.ZeroAddress, 0);
    await c.waitForDeployment();
    state = { ...state, escrow: await c.getAddress(), fromBlock: (await c.deploymentTransaction().wait()).blockNumber, deployedAt: new Date().toISOString() };
    fs.writeFileSync(STATE, JSON.stringify(state, null, 1));
  }
  console.log("\nContract:", state.escrow);

  // stand-in for the parties' wallets: answers eth_signTypedData_v4 with a key and holds no POL
  const walletOf = (s) => ({
    async request({ method, params }) {
      if (method === "eth_signTypedData_v4") {
        const d = JSON.parse(params[1]);
        const types = { ...d.types };
        delete types.EIP712Domain;
        return s.signTypedData(d.domain, types, d.message);
      }
      if (method === "eth_chainId") return "0x" + CHAIN.toString(16);
      if (method === "eth_accounts" || method === "eth_requestAccounts") return [s.address];
      return p.send(method, params || []);
    },
  });
  const orders = new Map();
  const relay = createRelay({
    signer: w.OPERATOR, escrow: state.escrow, token: JPYC,
    wallets: (u) => ({ payer: w.PAYER.address, payee: w.PAYEE.address }[u] || null),
    expectedOffer: async (_, __, t) => orders.get(t.ref) || null,
    limits: { minRelayerBalance: ethers.parseEther("0.05"), perUserPerDay: 100 },
    ledgerPath: path.join(ROOT, "reports", "testnet-relay.jsonl"),
  });
  const roleOf = new Map([[w.PAYER.address, "payer"], [w.PAYEE.address, "payee"]]);
  const sdk = (s) => Yenrail({
    contract: state.escrow, token: JPYC, chainId: CHAIN, fromBlock: state.fromBlock, provider: walletOf(s), account: s.address, pollMs: 2000, timeoutMs: 300000,
    relay: (tx) => relay.send(tx, { userId: roleOf.get(s.address) }),
  });
  const P = sdk(w.PAYER), E = sdk(w.PAYEE), R = Yenrail({ contract: state.escrow, token: JPYC, chainId: CHAIN, fromBlock: state.fromBlock, provider: { request: ({ method, params }) => p.send(method, params || []) } });
  const fee = w.OPERATOR.address;
  const lines = ["# Testnet run (Polygon Amoy, chain 80002, testnet JPYC)", "", `Contract \`${state.escrow}\`, token \`${JPYC}\`, ${new Date().toISOString()}`, ""];
  const polBefore = { payer: await p.getBalance(w.PAYER.address), payee: await p.getBalance(w.PAYEE.address) };
  const opBefore = await p.getBalance(w.OPERATOR.address);
  const t0 = Date.now();
  const pay = async (over) => {
    const offer = await E.signOffer({ payer: w.PAYER.address, terms: { orderId: "testnet-" + Date.now() + Math.random(), payee: w.PAYEE.address, amount: String(AMOUNT), fee: String(FEE), feeRecipient: fee, deliverInDays: 1, reviewDays: 1, revisionDays: 1, rejects: 1, ...over } });
    orders.set(offer.terms.ref, offer.terms);
    return P.checkout(offer);
  };
  const results = [];
  const step = async (title, fn) => {
    const t = Date.now();
    try {
      const note = await fn();
      results.push(true);
      lines.push(`- passed: ${title} (${((Date.now() - t) / 1000).toFixed(1)} s)${note ? ": " + note : ""}`);
    } catch (e) {
      results.push(false);
      lines.push(`- **FAILED**: ${title}: ${e.code || ""} ${e.message}`);
    }
    console.log(lines.at(-1));
  };
  let id;
  await step("payment (one signature, no approval), delivery, rejection, redelivery, release", async () => {
    ({ dealId: id } = await pay());
    await E.deliver(id, Yenrail.hashBytes(new TextEncoder().encode("v1")));
    await P.reject(id);
    await E.deliver(id, Yenrail.hashBytes(new TextEncoder().encode("v2")));
    await P.release(id);
    const d = await R.getDeal(id);
    if (d.status !== "closed") throw new Error("not closed");
    return `deal ${id}`;
  });
  await step("payee declines (refund in full)", async () => {
    const { dealId } = await pay();
    await E.refund(dealId);
  });
  await step("settlement (split proposed and accepted)", async () => {
    const { dealId } = await pay();
    await P.proposeSplit(dealId, String(AMOUNT * 0.6));
    await E.acceptSplit(dealId, String(AMOUNT * 0.6));
  });
  await step("the relayer refuses a payment with altered terms", async () => {
    const offer = await E.signOffer({ payer: w.PAYER.address, terms: { orderId: "testnet-x" + Date.now(), payee: w.PAYEE.address, amount: String(AMOUNT), fee: String(FEE), feeRecipient: fee, deliverInDays: 1, reviewDays: 1, revisionDays: 1, rejects: 1 } });
    orders.set(offer.terms.ref, { ...offer.terms, fee: 0n });
    try {
      await P.checkout(offer);
    } catch (e) {
      if (e.code === "terms_mismatch") return "terms_mismatch";
      throw e;
    }
    throw new Error("it went through");
  });
  await step("fees pushed to the platform", async () => {
    await R.request; // noop
    const before = await token.balanceOf(fee);
    await relay.send({ to: state.escrow, data: ethers.id("pushFees(address)").slice(0, 10) + fee.slice(2).toLowerCase().padStart(64, "0") }, { userId: null }).then((r) => p.waitForTransaction(r.txHash));
    return `received ${ethers.formatUnits((await token.balanceOf(fee)) - before, 18)}`;
  });
  await step("trace and books", async () => {
    const t = await R.trace(id);
    const rec = await R.reconcile({ fromBlock: state.fromBlock });
    if (!rec.ok) throw new Error("books do not balance " + rec.diff);
    return `deal ${id}: ${t.length} events; contract balance ${rec.balance} = open ${rec.openTotal} + fees ${rec.feesOwed} + deferred ${rec.payoutsOwed}`;
  });
  const polAfter = { payer: await p.getBalance(w.PAYER.address), payee: await p.getBalance(w.PAYEE.address) };
  const spent = opBefore - (await p.getBalance(w.OPERATOR.address));
  lines.push("", `parties' POL: payer ${polBefore.payer === polAfter.payer ? "unchanged" : "**decreased**"}, payee ${polBefore.payee === polAfter.payee ? "unchanged" : "**decreased**"}`);
  lines.push(`gas spent by the relayer ${ethers.formatEther(spent)} POL (${((Date.now() - t0) / 1000).toFixed(0)} s in total)`);
  lines.push("", `**Result: ${results.filter(Boolean).length} / ${results.length}**`);
  fs.writeFileSync(path.join(ROOT, "reports", "run-testnet.md"), lines.join("\n") + "\n");
  await show();
}

main().catch((e) => {
  console.error(e.message || e);
  process.exitCode = 1;
});
