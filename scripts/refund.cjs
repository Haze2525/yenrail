#!/usr/bin/env node
// Sign and send a refund, on the owner's machine. The server only prepares the transfer back to the payer; the key
// that can move the shop's money signs it here and never leaves this machine.
//
//   node scripts/refund.cjs --api https://pay.example/pay --key-file api-key.txt --payment <payment id> [--amount 500] [--reason "..."] --phrase phrase.txt
//   node scripts/refund.cjs --api ... --key-file ... --refund rfd_... --phrase phrase.txt        (a refund already made)
//   node scripts/refund.cjs --api ... --key-file ... --payment <id> --wallet-key key.txt          (refund from another wallet of yours)
//   --dry-run    show the refund and who would sign it; send nothing
//
// --phrase is the recovery phrase behind your xpub (an address per order): the script finds the key of the address
// that was paid. A full refund of a payment that paid a fee cannot come from that address alone (it received the
// amount less the fee): refund what it holds from it, and the rest with --wallet-key from another wallet.
// Secrets are read from files, never from the command line.
const fs = require("node:fs");
const crypto = require("node:crypto");
const { ethers } = require("ethers");
const { receivingWallets, RANGES } = require("../server/receiving.cjs");

function args(argv) {
  const o = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith("--")) throw new Error("Unexpected argument: " + a);
    if (a === "--dry-run") o.dryRun = true;
    else o[a.slice(2).replace(/-([a-z])/g, (_, c) => c.toUpperCase())] = argv[++i];
  }
  return o;
}
const readSecret = (file) => fs.readFileSync(file, "utf8").trim();

/** The wallet that holds `address`, from a recovery phrase (the receiving addresses) or a private key. */
function signerFor(address, o) {
  if (o.walletKey) {
    const w = new ethers.Wallet(readSecret(o.walletKey));
    if (w.address.toLowerCase() !== address.toLowerCase()) throw new Error(`The key in --wallet-key is for ${w.address}, but the refund is from ${address}`);
    return w;
  }
  if (!o.phrase) throw new Error("Give --phrase <file> (the recovery phrase behind your xpub) or --wallet-key <file>");
  const phrase = readSecret(o.phrase);
  const count = Number(o.count || 2000);
  for (const range of Object.values(RANGES)) {
    for (let from = 0; from < count; from += 200) {
      const found = receivingWallets(phrase, Math.min(count, from + 200), undefined, range).slice(from).find((w) => w.address.toLowerCase() === address.toLowerCase());
      if (found) return found;
    }
  }
  throw new Error(`${address} is not among the first ${count} receiving addresses of this phrase (try --count, or --wallet-key)`);
}

async function main(argv, io = { fetch, log: console.log }) {
  const o = args(argv);
  if (!o.api || !o.keyFile) throw new Error("Give --api <the checkout's URL, e.g. https://pay.example/pay> and --key-file <a file holding the API key>");
  if (!o.payment && !o.refund) throw new Error("Give --payment <payment id> or --refund <refund id>");
  const base = o.api.replace(/\/+$/, "") + "/v1";
  const key = readSecret(o.keyFile);
  const call = async (method, path, body, idem) => {
    const r = await io.fetch(base + path, { method, headers: Object.assign({ authorization: "Bearer " + key, "content-type": "application/json" }, idem ? { "idempotency-key": idem } : {}), body: body ? JSON.stringify(body) : undefined });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(`${method} ${path}: ${r.status} ${(j.error && j.error.message) || ""}`);
    return j;
  };
  let refund;
  if (o.refund) refund = await call("GET", "/refunds/" + encodeURIComponent(o.refund));
  else {
    const from = o.walletKey ? new ethers.Wallet(readSecret(o.walletKey)).address : o.from;
    if (o.dryRun) {
      const p = await call("GET", "/payments/" + encodeURIComponent(o.payment));
      io.log(`Would refund ${o.amount || "all that is left"} of payment ${p.id} (${p.amount} ${p.currency}, refunded so far ${p.refunded}) to ${p.payer}${from ? " from " + from : ""}. Nothing was made or sent.`);
      return null;
    }
    refund = await call("POST", "/refunds", { payment: o.payment, amount: o.amount, reason: o.reason, from }, crypto.randomUUID());
  }
  if (refund.status === "refunded") {
    io.log(`Already refunded: ${refund.amount} ${refund.currency} to ${refund.to} in ${refund.txHash}`);
    return refund;
  }
  if (refund.status !== "open" || !refund.sign) throw new Error(`The refund is ${refund.status}; make a new one`);
  const signer = signerFor(refund.from, o);
  const m = refund.sign.message;
  // the server is not trusted with the terms: check what is about to be signed against what it said the refund is
  if (m.from.toLowerCase() !== refund.from.toLowerCase() || m.to.toLowerCase() !== refund.to.toLowerCase() || BigInt(m.value) !== ethers.parseUnits(refund.amount, o.decimals ? Number(o.decimals) : 18)) throw new Error("The transfer to sign does not match the refund; nothing was signed");
  io.log(`Refund ${refund.id}: ${refund.amount} ${refund.currency} from ${refund.from} to ${refund.to}`);
  if (o.dryRun) {
    io.log("Dry run: nothing was signed or sent.");
    return refund;
  }
  const signature = await signer.signTypedData(refund.sign.domain, refund.sign.types, m);
  const done = await call("POST", `/refunds/${refund.id}/submit`, { signature });
  io.log(`Sent: ${done.txHash}`);
  return done;
}

if (require.main === module) {
  main(process.argv.slice(2)).catch((e) => {
    console.error(e.message);
    process.exit(1);
  });
}

module.exports = { main, signerFor };
