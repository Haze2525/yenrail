#!/usr/bin/env node
// Take JPYC back to yen through JPYC EX, on the owner's machine. Book the redemption at JPYC EX first
// (https://ex.jpyc.co.jp/ -> 償還): it shows an address, the quantity and a deadline. This script has the server
// prepare exactly that transfer, checks it against what you typed, and signs it with the wallet registered at
// JPYC EX. The key never leaves this machine. JPYC EX pays the yen into your bank account; this project never
// sees the account and never holds yen.
//
//   node scripts/redeem.cjs --api https://pay.example/pay --key-file api-key.txt --status
//   node scripts/redeem.cjs --api ... --key-file ... --to 0x... --amount 6000 --deadline 2026-12-13T15:00:00+09:00 [--reference R-0001] --wallet-key key.txt
//   node scripts/redeem.cjs --api ... --key-file ... --redemption rdm_... --wallet-key key.txt      (one already prepared)
//   --dry-run    show what would be signed; sign and send nothing
//
// Copy the address from the JPYC EX screen, not from a message or a mail: a transfer to any other address is lost.
// Secrets are read from files, never from the command line.
const fs = require("node:fs");
const crypto = require("node:crypto");
const { ethers } = require("ethers");

function args(argv) {
  const o = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith("--")) throw new Error("Unexpected argument: " + a);
    if (a === "--dry-run" || a === "--status") o[a.slice(2).replace(/-([a-z])/g, (_, c) => c.toUpperCase())] = true;
    else o[a.slice(2).replace(/-([a-z])/g, (_, c) => c.toUpperCase())] = argv[++i];
  }
  return o;
}
const readSecret = (file) => fs.readFileSync(file, "utf8").trim();

async function main(argv, io = { fetch, log: console.log }) {
  const o = args(argv);
  if (!o.api || !o.keyFile) throw new Error("Give --api <the checkout's URL, e.g. https://pay.example/pay> and --key-file <a file holding the API key>");
  const base = o.api.replace(/\/+$/, "") + "/v1";
  const key = readSecret(o.keyFile);
  const call = async (method, path, body, idem) => {
    const r = await io.fetch(base + path, { method, headers: Object.assign({ authorization: "Bearer " + key, "content-type": "application/json" }, idem ? { "idempotency-key": idem } : {}), body: body ? JSON.stringify(body) : undefined });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(`${method} ${path}: ${r.status} ${(j.error && j.error.message) || ""}`);
    return j;
  };
  if (o.status) {
    const r = await call("GET", "/redeemable");
    io.log(`Registered wallet ${r.wallet}: holds ${r.balance}, booked ${r.booked}, can book ${r.available} now.` + (Number(r.elsewhere) > 0 ? ` ${r.elsewhere} waits in other addresses of the shop (move it with scripts/sweep.cjs first).` : ""));
    return r;
  }
  let f;
  if (o.redemption) f = await call("GET", "/redemptions/" + encodeURIComponent(o.redemption));
  else {
    if (!o.to || !o.amount || !o.deadline) throw new Error("Give --to, --amount and --deadline exactly as JPYC EX shows them for the booking (or --redemption rdm_...)");
    if (o.dryRun) {
      io.log(`Would prepare: ${o.amount} JPYC to ${o.to} before ${o.deadline}. Nothing was made or sent.`);
      return null;
    }
    f = await call("POST", "/redemptions", { to: o.to, amount: o.amount, deadline: o.deadline, reference: o.reference }, crypto.randomUUID());
  }
  if (f.status === "sent") {
    io.log(`Already sent: ${f.amount} JPYC to ${f.to} in ${f.txHash}`);
    return f;
  }
  if (f.status !== "open" || !f.sign) throw new Error(`The redemption is ${f.status}; book again at JPYC EX`);
  const m = f.sign.message;
  // the server is not trusted with the terms: what is signed must be what you typed and what JPYC EX showed
  const typed = (x) => String(x).replace(/,/g, "").trim();
  if (o.to && m.to.toLowerCase() !== String(o.to).toLowerCase()) throw new Error("The address to sign is not the one you gave; nothing was signed");
  if (o.amount && BigInt(m.value) !== ethers.parseUnits(typed(o.amount), 18)) throw new Error("The quantity to sign is not the one you gave; nothing was signed");
  if (m.to.toLowerCase() !== f.to.toLowerCase() || m.from.toLowerCase() !== f.from.toLowerCase() || BigInt(m.value) !== ethers.parseUnits(f.amount, 18)) throw new Error("The transfer to sign does not match the redemption; nothing was signed");
  if (!o.walletKey) throw new Error("Give --wallet-key <file> (the key of the wallet registered at JPYC EX)");
  const signer = new ethers.Wallet(readSecret(o.walletKey));
  if (signer.address.toLowerCase() !== f.from.toLowerCase()) throw new Error(`The key in --wallet-key is for ${signer.address}, but JPYC EX redeems only from the registered wallet ${f.from}`);
  io.log(`Redemption ${f.id}: ${f.amount} JPYC from ${f.from} to ${f.to}, before ${f.deadline}`);
  if (o.dryRun) {
    io.log("Dry run: nothing was signed or sent.");
    return f;
  }
  const signature = await signer.signTypedData(f.sign.domain, f.sign.types, m);
  const done = await call("POST", `/redemptions/${f.id}/submit`, { signature });
  io.log(`Sent: ${done.txHash}. JPYC EX pays ${done.amount} yen into the bank account registered there.`);
  return done;
}

if (require.main === module) {
  main(process.argv.slice(2)).catch((e) => {
    console.error(e.message);
    process.exit(1);
  });
}

module.exports = { main };
