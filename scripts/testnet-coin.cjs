// "Priced in yen, paid in any coin" end to end on a real testnet (Polygon Amoy, chain 80002) with the official testnet
// JPYC: deploy CoinPay at its fixed address, quote one invoice in the chain's coin and pay it without telling the
// server (the server must find it on chain), and pay another in JPYC with one signature and no gas.
//
//   node scripts/testnet.cjs keys            (once) testnet-only keys in .env.testnet
//   by hand: Amoy POL to OPERATOR, testnet JPYC to PAYER (see scripts/testnet-shop.cjs)
//   node scripts/testnet-coin.cjs run        runs it -> reports/run-testnet-coin.md
//
// OPERATOR pays the gas, deploys CoinPay if it is missing, and is the buyer who pays in the chain's coin. The rate is a
// fixed test rate (there is no price feed for testnet coins): what is checked is the flow, not the price.
const fs = require("node:fs");
const path = require("node:path");
const { ethers } = require("ethers");
const { createCoinCheckout } = require("../server/coin-checkout.cjs");
const { FailoverProvider, DEFAULT_RPC } = require("../server/rpc.cjs");

const ROOT = path.join(__dirname, "..");
const ENV = path.join(ROOT, ".env.testnet");
const OUT = path.join(ROOT, "reports", "run-testnet-coin.md");
const JPYC = "0xE7C3D8C9a439feDe00D2600032D5dB0Be71C3c29";
const PROXY = "0x4e59b44847b379578588920cA78FbF26c0B4956C";
const RPCS = (process.env.AMOY_RPC || DEFAULT_RPC[80002].join(",")).split(",");
const RATE_POL = "3000"; // yen per POL, for the test only
const EXPLORER = "https://amoy.polygonscan.com/tx/";
const sleep = (ms) => new Promise((ok) => setTimeout(ok, ms));
const artifact = (name) => JSON.parse(fs.readFileSync(path.join(ROOT, `artifacts/contracts/${name}.sol/${name}.json`), "utf8"));

function loadKeys() {
  const o = {};
  for (const line of fs.readFileSync(ENV, "utf8").split(/\r?\n/)) {
    const m = line.match(/^(\w+)=(0x[0-9a-fA-F]{64})$/);
    if (m) o[m[1]] = m[2];
  }
  return o;
}

async function deployFixed(name, deployer) {
  const a = artifact(name);
  const address = ethers.getCreate2Address(PROXY, ethers.ZeroHash, ethers.keccak256(a.bytecode));
  if ((await deployer.provider.getCode(address)) !== "0x") return { address, tx: null };
  const tx = await deployer.sendTransaction({ to: PROXY, data: ethers.concat([ethers.ZeroHash, a.bytecode]) });
  await tx.wait();
  if ((await deployer.provider.getCode(address)) === "0x") throw new Error(`${name} did not deploy at ${address}`);
  return { address, tx: tx.hash };
}

async function main() {
  if (process.argv[2] !== "run") return console.log("node scripts/testnet-coin.cjs run");
  const keys = loadKeys();
  const provider = new FailoverProvider(RPCS, 80002);
  const operator = new ethers.Wallet(keys.OPERATOR, provider);
  const payer = new ethers.Wallet(keys.PAYER, provider);
  const rows = [];
  const say = (k, v) => {
    rows.push([k, v]);
    console.log(`${k.padEnd(44)} ${v}`);
  };
  const started = Date.now();
  const polBefore = await provider.getBalance(operator.address);

  const coinPay = await deployFixed("CoinPay", operator);
  say("CoinPay", coinPay.address + (coinPay.tx ? ` (deployed in ${coinPay.tx})` : " (already there)"));
  const splitter = await deployFixed("PaySplitter", operator);
  say("PaySplitter", splitter.address + (splitter.tx ? ` (deployed in ${splitter.tx})` : " (already there)"));

  const shop = ethers.Wallet.createRandom().address; // a fresh address per run: what it receives is all from this run
  const feeRecipient = ethers.Wallet.createRandom().address;
  const jpyc = new ethers.Contract(JPYC, ["function balanceOf(address) view returns (uint256)"], provider);
  const checkout = createCoinCheckout({
    provider, chainId: 80002, payee: shop, coinPay: coinPay.address, splitter: splitter.address, gasWallet: operator,
    assets: [
      { symbol: "POL", native: true, decimals: 18 },
      { symbol: "JPYC", token: JPYC, decimals: 18, yen: true, eip3009: { name: "JPY Coin", version: "1" } },
    ],
    rates: async (s) => {
      if (s !== "POL") throw Object.assign(new Error("no rate"), { code: "no_rate", name: "RateError" });
      return ethers.parseUnits(RATE_POL, 18);
    },
    feeYen: "5", feeRecipient, confirmations: 2, // the fee on Polygon (PROJECT_FEE.amount); Amoy takes none by default
  });

  // 1. the chain's coin, and the buyer closes the page: nobody tells the server
  const a = await checkout.createInvoice({ amount: "6" });
  const pol = (await checkout.quote(a.id)).options.find((o) => o.symbol === "POL");
  say("invoice A (6 yen) quoted in POL", `${pol.amount} POL at ${RATE_POL} yen (test rate)`);
  const sent = await operator.sendTransaction(pol.tx);
  await sent.wait();
  say("paid in POL, not reported", EXPLORER + sent.hash);
  let found = null;
  for (let i = 0; i < 30 && !found; i++) {
    await sleep(4000);
    await checkout.tick();
    const inv = await checkout.get(a.id);
    if (inv.status === "paid") found = inv;
  }
  if (!found) throw new Error("The server did not find the POL payment on chain");
  say("found on chain by the server", `${found.paid.amount} ${found.paid.symbol}, of it to the fee recipient ${found.paid.fee} ${found.paid.symbol} (5 yen), payer ${found.paid.payer}`);
  const again = await checkout.confirm({ invoiceId: a.id, txHash: sent.hash });
  say("reported afterwards as well", again.status + " (no second payment)");

  // 2. JPYC with one signature: the buyer sends no transaction
  const b = await checkout.createInvoice({ amount: "100" });
  const j = (await checkout.quote(b.id)).options.find((o) => o.symbol === "JPYC");
  const payerPolBefore = await provider.getBalance(payer.address);
  const jpycBefore = await jpyc.balanceOf(payer.address);
  const sig = ethers.Signature.from(await payer.signTypedData(j.typedData.domain, j.typedData.types, Object.assign({}, j.typedData.message, { from: payer.address })));
  let paid = await checkout.submit({ invoiceId: b.id, symbol: "JPYC", payer: payer.address, sig: { v: sig.v, r: sig.r, s: sig.s } });
  for (let i = 0; i < 20 && paid.status !== "paid"; i++) {
    await sleep(3000);
    paid = await checkout.get(b.id);
  }
  if (paid.status !== "paid") throw new Error("The JPYC payment did not settle: " + paid.status);
  say("invoice B (100 yen) paid in JPYC by signature", EXPLORER + paid.paid.txHash);
  say("the buyer's POL", (await provider.getBalance(payer.address)) === payerPolBefore ? "unchanged (no gas)" : "changed");
  say("the buyer's JPYC", `${ethers.formatUnits(jpycBefore, 18)} -> ${ethers.formatUnits(await jpyc.balanceOf(payer.address), 18)}`);

  const shopJpyc = ethers.formatUnits(await jpyc.balanceOf(shop), 18);
  const feeJpyc = ethers.formatUnits(await jpyc.balanceOf(feeRecipient), 18);
  say("the shop received", `${ethers.formatEther(await provider.getBalance(shop))} POL and ${shopJpyc} JPYC`);
  say("the fee recipient received", `${ethers.formatEther(await provider.getBalance(feeRecipient))} POL and ${feeJpyc} JPYC`);
  say("OPERATOR's POL spent (gas, the POL payment, any deployment)", ethers.formatEther(polBefore - (await provider.getBalance(operator.address))));

  const md = [
    "# Any coin on Polygon Amoy",
    "",
    `Run at ${new Date(started).toISOString()} by scripts/testnet-coin.cjs (${Math.round((Date.now() - started) / 1000)} s). The POL rate is a fixed test rate.`,
    "",
    "| Step | Result |",
    "|---|---|",
    ...rows.map(([k, v]) => `| ${k} | ${String(v).replace(/\|/g, "\\|")} |`),
    "",
  ].join("\n");
  fs.writeFileSync(OUT, md);
  console.log("-> " + path.relative(ROOT, OUT));
  provider.destroy();
}

main().then(() => process.exit(0), (e) => {
  console.error(e);
  process.exit(1);
});
