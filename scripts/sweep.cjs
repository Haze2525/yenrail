#!/usr/bin/env node
// Move what the shop's receiving addresses hold to one address. Run it on the owner's machine.
//
//   node scripts/sweep.cjs --phrase phrase.txt --to 0xDEST --rpc https://polygon.gateway.tenderly.co --gas-key gas.txt [--chain 137] [--count 200 | --gap 1000] [--min 1] [--dry-run]
//
// Each receiving address signs an EIP-3009 transfer of its whole balance to --to; the gas wallet (--gas-key, holding a
// little of the chain's coin, no tokens) sends them, so the receiving addresses need no coin of their own.
//
// Privacy: one sweep shows on chain that these addresses belong together. Sweep rarely, to an address you never give
// to buyers, or skip sweeping and pay out from the addresses one by one. docs/PRIVACY.md explains the trade.
const fs = require("node:fs");
const crypto = require("node:crypto");
const { ethers } = require("ethers");
const Yenrail = require("../sdk/yenrail.js");
const { RECEIVING_PATH, RANGES } = require("../server/receiving.cjs");

const args = process.argv.slice(2);
const opt = (name, dflt) => {
  const i = args.indexOf("--" + name);
  return i >= 0 ? args[i + 1] : dflt;
};
const flag = (name) => args.includes("--" + name);
const fail = (m) => {
  console.error(m);
  process.exit(1);
};

async function main() {
  const phraseFile = opt("phrase");
  const to = opt("to");
  const rpc = opt("rpc");
  if (!phraseFile || !rpc || !ethers.isAddress(to)) fail("Usage: --phrase <file> --to <address> --rpc <url> --gas-key <file> [--chain 137] [--token 0x… --token-name … --token-version …] [--count n | --gap n] [--min units] [--dry-run]");
  const chainId = Number(opt("chain", "137"));
  const preset = opt("token") ? { token: opt("token"), tokenName: opt("token-name"), tokenVersion: opt("token-version", "1"), decimals: Number(opt("decimals", "18")) } : Yenrail.token(chainId, "JPYC");
  const provider = new ethers.JsonRpcProvider(rpc, chainId, { staticNetwork: true });
  const token = new ethers.Contract(preset.token, ["function balanceOf(address) view returns (uint256)", "function transferWithAuthorization(address from,address to,uint256 value,uint256 validAfter,uint256 validBefore,bytes32 nonce,uint8 v,bytes32 r,bytes32 s)"], provider);
  const phrase = fs.readFileSync(phraseFile, "utf8").trim();
  const min = ethers.parseUnits(opt("min", "1"), preset.decimals);
  // Every order takes an address, paid or not, so long runs of empty addresses are normal (unpaid invoices).
  // Look at --count addresses per range (the server's GET /v1/shop gives addressesUsed), or else until --gap
  // addresses in a row (default 1000) are empty.
  const count = opt("count") ? Number(opt("count")) : null;
  const gap = Number(opt("gap", "1000"));
  const BATCH = 50;
  const root = ethers.HDNodeWallet.fromPhrase(phrase, process.env.PHRASE_PASSWORD || undefined, RECEIVING_PATH);
  const found = [];
  let looked = 0;
  for (const range of Object.values(RANGES)) {
    let empty = 0;
    const limit = count || 1e9;
    for (let i = 0; i < limit && (count || empty < gap); i += BATCH) {
      const part = Array.from({ length: Math.min(BATCH, limit - i) }, (_, j) => root.deriveChild(range + i + j)); // derived as needed
      const bals = await Promise.all(part.map((w) => token.balanceOf(w.address)));
      looked += part.length;
      for (let j = 0; j < part.length; j++) {
        if (bals[j] >= min) {
          found.push({ w: part[j], b: bals[j] });
          empty = 0;
        } else empty++;
      }
    }
  }
  console.log(`looked at ${looked} addresses.`);
  const total = found.reduce((s, x) => s + x.b, 0n);
  console.log(`${found.length} addresses hold ${ethers.formatUnits(total, preset.decimals)} in all.`);
  if (!found.length || flag("dry-run")) return;
  const gasKey = opt("gas-key");
  if (!gasKey) fail("--gas-key <file> is needed to send (or use --dry-run)");
  const gas = new ethers.Wallet(fs.readFileSync(gasKey, "utf8").trim(), provider);
  const domain = { name: preset.tokenName, version: String(preset.tokenVersion), chainId, verifyingContract: preset.token };
  const types = { TransferWithAuthorization: [{ name: "from", type: "address" }, { name: "to", type: "address" }, { name: "value", type: "uint256" }, { name: "validAfter", type: "uint256" }, { name: "validBefore", type: "uint256" }, { name: "nonce", type: "bytes32" }] };
  const validBefore = (await provider.getBlock("latest")).timestamp + 3600; // the chain's clock, not this computer's
  // count the gas wallet's transactions here (a provider's cached count can repeat one). Use a gas wallet nothing else sends from
  let txNonce = await provider.getTransactionCount(gas.address, "pending");
  for (const { w, b } of found) {
    const nonce = "0x" + crypto.randomBytes(32).toString("hex");
    const sig = ethers.Signature.from(await w.signTypedData(domain, types, { from: w.address, to, value: b, validAfter: 0, validBefore, nonce }));
    const tx = await token.connect(gas).transferWithAuthorization(w.address, to, b, 0, validBefore, nonce, sig.v, sig.r, sig.s, { nonce: txNonce++ });
    await tx.wait();
    console.log(`${w.address} → ${to}  ${ethers.formatUnits(b, preset.decimals)}  ${tx.hash}`);
  }
}

main().catch((e) => fail(e.message));
