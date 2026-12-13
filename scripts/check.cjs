#!/usr/bin/env node
// Check that a running checkout server takes a real payment from start to finish, on a test network.
// It makes an invoice, pays it with a test buyer, and reads back what the shop would see: the payment, the balances
// on chain, the receipt, the events and their webhook deliveries, the books against the chain, and (optionally) a refund.
//
//   npx yenrail check --api https://pay.example/pay --key-file api-key.txt --buyer-key-file buyer-key.txt
//     [--rpc <test network RPC>] [--amount 3] [--phrase phrase.txt | --refund-key-file shop-key.txt] [--json]
//
// --api        where the checkout is mounted (the URL the pay button's endpoint points to)
// --key-file   a file holding the shop's API key (the full key: it makes an invoice)
// --buyer-key-file  a file holding a test buyer's private key. The buyer needs test JPYC and no gas
// --rpc        a node of the same test network, to read the balances (default for Polygon Amoy: a public node)
// --phrase / --refund-key-file  to sign a refund of 1 token back to the buyer, as the shop's owner does
// --json       print the result as JSON (for CI)
//
// It refuses to run against anything but a test network (Polygon Amoy, Sepolia, a local chain): it moves tokens.
// Exit code 0 when every step passed, 1 otherwise. Secrets are read from files, never from the command line.
"use strict";
const fs = require("node:fs");
const crypto = require("node:crypto");
const { ethers } = require("ethers");

const TEST_CHAINS = { 80002: "Polygon Amoy", 11155111: "Sepolia", 31337: "local chain", 1337: "local chain" };
const DEFAULT_RPC = { 80002: "https://polygon-amoy-bor-rpc.publicnode.com" };
const AUTH = [
  { name: "from", type: "address" }, { name: "to", type: "address" }, { name: "value", type: "uint256" },
  { name: "validAfter", type: "uint256" }, { name: "validBefore", type: "uint256" }, { name: "nonce", type: "bytes32" },
];
const TOKEN_ABI = ["function balanceOf(address) view returns (uint256)"];

function args(argv) {
  const o = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith("--")) throw new Error("Unexpected argument: " + a);
    if (a === "--json") o.json = true;
    else o[a.slice(2).replace(/-([a-z])/g, (_, c) => c.toUpperCase())] = argv[++i];
  }
  return o;
}
const readSecret = (file) => fs.readFileSync(file, "utf8").trim();
const sleep = (ms) => new Promise((ok) => setTimeout(ok, ms));

/**
 * @param {string[]} argv
 * @param {{ fetch?: typeof fetch, log?: (line: string) => void, provider?: import('ethers').Provider, refund?: Function, waitMs?: number }} [io]
 *        provider: read the chain with this instead of --rpc; refund: scripts/refund.cjs main (injected in tests)
 * @returns {Promise<{ ok: boolean, chainId: number|null, invoice: string|null, steps: {name:string, ok:boolean|null, detail:string}[] }>}
 */
async function main(argv, io = {}) {
  const f = io.fetch || fetch;
  const log = io.log || console.log;
  const o = args(argv);
  const steps = [];
  const result = { ok: false, chainId: null, invoice: null, steps };
  const step = (name, ok, detail) => {
    steps.push({ name, ok, detail: detail || "" });
    if (!o.json) log(`${ok === null ? "skip" : ok ? "ok  " : "FAIL"}  ${name}${detail ? ": " + detail : ""}`);
    return ok;
  };
  const finish = () => {
    result.ok = steps.length > 0 && steps.every((s) => s.ok !== false);
    if (o.json) log(JSON.stringify(result, null, 1));
    else log(result.ok ? "\nEvery step passed." : "\nStopped or failed: see the FAIL lines above.");
    return result;
  };

  if (!o.api || !o.keyFile || !o.buyerKeyFile) throw new Error("Give --api <the checkout's URL>, --key-file <the API key> and --buyer-key-file <a test buyer's key>");
  const base = o.api.replace(/\/+$/, "");
  const key = readSecret(o.keyFile);
  const buyer = new ethers.Wallet(readSecret(o.buyerKeyFile));
  const amount = String(o.amount || "3");
  const call = async (method, path, body, headers = {}, auth = true) => {
    const r = await f(base + path, { method, headers: Object.assign({ "content-type": "application/json" }, auth ? { authorization: "Bearer " + key } : {}, headers), body: body ? JSON.stringify(body) : undefined });
    const j = await r.json().catch(() => ({}));
    return { status: r.status, body: j };
  };
  const why = (r) => `${r.status} ${(r.body && r.body.error && (r.body.error.code + " " + r.body.error.message)) || ""}`.trim();

  // 1. the server answers, and it is on a test network
  let shop;
  try {
    const r = await call("GET", "/v1/shop");
    if (r.status !== 200) {
      step("the server answers with this API key", false, why(r));
      return finish();
    }
    shop = r.body;
  } catch (e) {
    step("the server answers", false, e.message);
    return finish();
  }
  result.chainId = Number(shop.chainId);
  if (!TEST_CHAINS[result.chainId]) {
    step("a test network", false, `chain ${shop.chainId}: this check moves tokens and runs on test networks only`);
    return finish();
  }
  step("the server answers, on a test network", true, `${shop.name || "shop"} on ${TEST_CHAINS[result.chainId]}, ${shop.currency}, fee ${shop.fee}`);

  const health = await call("GET", "/v1/health");
  const h = health.body || {};
  const gasNote = h.gas ? (h.gas.balance != null ? `gas wallet ${Number(h.gas.balance).toFixed(4)}${h.gas.low ? " (below its floor)" : ""}` : "gas wallet unreadable") : "no gas wallet";
  if (!step("health: the chain, the gas wallet and the store", health.status === 200 && h.ok === true, h.rpc ? `block ${h.rpc.block}, ${gasNote}, store ${h.store && h.store.ok ? "ok" : "not ok"}` : why(health))) return finish();

  // 2. an invoice, made twice with one idempotency key
  const idem = "yenrail-check-" + crypto.randomUUID();
  const orderId = "check-" + Date.now();
  const a = await call("POST", "/v1/invoices", { amount, orderId, memo: "yenrail check" }, { "idempotency-key": idem });
  const b = await call("POST", "/v1/invoices", { amount, orderId, memo: "yenrail check" }, { "idempotency-key": idem });
  if (!step("an invoice, and the same one again for a retried request", a.status < 300 && b.status < 300 && a.body.id === b.body.id, a.status < 300 ? a.body.id : why(a))) return finish();
  const id = a.body.id;
  result.invoice = id;

  // 3. what the pay button reads, without the key
  const viewR = await call("GET", "/invoice/" + encodeURIComponent(id), null, {}, false);
  const v = viewR.body;
  if (!step("the pay button can read the invoice", viewR.status === 200 && v.status === "open" && v.amount === amount && v.gasless === true, viewR.status === 200 ? `pays ${v.payee}${v.splitter ? `, fee ${v.fee} to ${v.feeRecipient}` : ""}` : why(viewR))) return finish();
  if (Number(v.chainId) !== result.chainId) {
    step("the invoice is on the same network", false, `invoice says chain ${v.chainId}`);
    return finish();
  }

  // the chain, to see the money move
  let provider = io.provider || null;
  const rpc = o.rpc || DEFAULT_RPC[result.chainId];
  if (!provider && rpc) provider = new ethers.JsonRpcProvider(rpc, result.chainId, { staticNetwork: true, cacheTimeout: -1 });
  const token = provider ? new ethers.Contract(v.token, TOKEN_ABI, provider) : null;
  const unit = (x) => ethers.parseUnits(String(x), v.decimals);
  const before = {};
  if (token) {
    try {
      before.buyer = await token.balanceOf(buyer.address);
      before.payee = await token.balanceOf(v.payee);
      before.fee = v.feeRecipient ? await token.balanceOf(v.feeRecipient) : 0n;
      before.gas = await provider.getBalance(buyer.address);
    } catch (e) {
      step("read the balances", false, `${rpc || "provider"}: ${e.shortMessage || e.message}`);
      return finish();
    }
    if (before.buyer < unit(amount)) {
      step("the test buyer holds enough", false, `${buyer.address} holds ${ethers.formatUnits(before.buyer, v.decimals)}, needs ${amount}`);
      return finish();
    }
  }

  // 4. the buyer signs once; the server sends it
  const now = provider ? (await provider.getBlock("latest")).timestamp : Math.floor(Date.now() / 1000);
  const validBefore = now + 1800;
  const domain = { name: v.tokenName, version: v.tokenVersion, chainId: Number(v.chainId), verifyingContract: v.token };
  const message = v.splitter
    ? { from: buyer.address, to: v.splitter, value: unit(v.amount), validAfter: 0, validBefore, nonce: ethers.keccak256(ethers.AbiCoder.defaultAbiCoder().encode(["address", "bytes32", "address", "uint256"], [v.payee, ethers.id(id), v.feeRecipient, unit(v.fee)])) }
    : { from: buyer.address, to: v.payee, value: unit(v.amount), validAfter: 0, validBefore, nonce: ethers.solidityPackedKeccak256(["bytes32", "uint256"], [ethers.id(id), 0]) };
  const sig = ethers.Signature.from(await buyer.signTypedData(domain, { [v.splitter ? "ReceiveWithAuthorization" : "TransferWithAuthorization"]: AUTH }, message));
  const t0 = Date.now();
  const paid = await call("POST", "/submit", { invoiceId: id, payer: buyer.address, validBefore: String(validBefore), sig: { v: sig.v, r: sig.r, s: sig.s } }, {}, false);
  if (!step("one signature pays the invoice", paid.status === 200 && paid.body.status === "paid", paid.status === 200 ? `${paid.body.txHash} in ${((Date.now() - t0) / 1000).toFixed(1)} s` : why(paid))) return finish();

  // 5. what the shop's API says
  const fee = v.splitter ? unit(v.fee) : 0n;
  const net = ethers.formatUnits(unit(amount) - fee, v.decimals).replace(/\.0$/, "");
  const p = await call("GET", "/v1/payments/" + encodeURIComponent(id));
  step("the API shows it paid, by this buyer, for the amount less the fee", p.status === 200 && p.body.status === "paid" && p.body.net === net && String(p.body.payer).toLowerCase() === buyer.address.toLowerCase(), p.status === 200 ? `net ${p.body.net}` : why(p));

  // 6. what the chain says
  if (token) {
    const after = { buyer: await token.balanceOf(buyer.address), payee: await token.balanceOf(v.payee), fee: v.feeRecipient ? await token.balanceOf(v.feeRecipient) : 0n, gas: await provider.getBalance(buyer.address) };
    const moved = before.buyer - after.buyer === unit(amount) && after.payee - before.payee === unit(amount) - fee && (!v.feeRecipient || after.fee - before.fee === fee || v.feeRecipient === v.payee);
    step("on chain: the buyer paid the amount, the shop got it less the fee, the fee went to its recipient", moved, `buyer -${ethers.formatUnits(before.buyer - after.buyer, v.decimals)}, shop +${ethers.formatUnits(after.payee - before.payee, v.decimals)}${v.feeRecipient ? `, fee +${ethers.formatUnits(after.fee - before.fee, v.decimals)}` : ""}`);
    step("the buyer paid no gas", after.gas === before.gas, after.gas === before.gas ? "the buyer's coin balance did not move" : "the buyer's coin balance moved");
  } else step("on chain balances", null, "no --rpc for this network");

  // 7. the receipt
  const rc = await call("GET", `/v1/payments/${encodeURIComponent(id)}/receipt`);
  step("a receipt", rc.status === 200 && !!rc.body.date, rc.status === 200 ? `${rc.body.kind}, ${rc.body.date}` : why(rc));

  // 8. the event, and its webhook deliveries
  const waitMs = io.waitMs ?? 30000;
  let ev = null;
  for (const until = Date.now() + waitMs; ;) {
    const e = await call("GET", "/v1/events?limit=100");
    ev = e.status === 200 ? (e.body.data || []).find((x) => x.type === "payment.paid" && x.data && x.data.id === id) : null;
    const pending = ev && (ev.deliveries || []).some((d) => d.status === "pending");
    if ((ev && !pending) || Date.now() > until) break;
    await sleep(2000);
  }
  if (!ev) step("a payment.paid event", false, "not in GET /v1/events");
  else if (!ev.deliveries || !ev.deliveries.length) step("a payment.paid event", true, "kept for GET /v1/events (no webhook endpoints set, nothing sent)");
  else {
    const bad = ev.deliveries.filter((d) => d.status !== "ok");
    step("the payment.paid webhook reached every endpoint", bad.length === 0, bad.length ? bad.map((d) => `${d.url}: ${d.status}${d.lastStatus ? " " + d.lastStatus : ""}${d.lastError ? " " + d.lastError : ""}`).join("; ") : ev.deliveries.map((d) => d.url).join(", "));
  }

  // 9. the books against the chain
  const vr = await call("GET", "/v1/verify");
  step("the store agrees with the chain", vr.status === 200 && Array.isArray(vr.body.problems) && vr.body.problems.length === 0, vr.status === 200 ? (vr.body.problems.length ? JSON.stringify(vr.body.problems).slice(0, 300) : `checked ${vr.body.checked}`) : why(vr));

  // 10. a refund of 1, signed as the shop's owner signs it
  if (o.phrase || o.refundKeyFile) {
    const refund = io.refund || require("./refund.cjs").main;
    const dir = fs.mkdtempSync(require("node:path").join(require("node:os").tmpdir(), "yenrail-check-"));
    try {
      const kf = require("node:path").join(dir, "key.txt");
      fs.writeFileSync(kf, key, { mode: 0o600 });
      const extra = o.phrase ? ["--phrase", o.phrase] : ["--wallet-key", o.refundKeyFile];
      const r = await refund(["--api", base, "--key-file", kf, "--payment", id, "--amount", "1", "--reason", "yenrail check", "--decimals", String(v.decimals), ...extra], { fetch: f, log: () => {} });
      step("a refund of 1 reaches the buyer", !!r && r.status === "refunded", r ? `${r.txHash || r.status}` : "no answer");
    } catch (e) {
      step("a refund of 1 reaches the buyer", false, e.message);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  } else step("a refund", null, "give --phrase or --refund-key-file to check it");

  return finish();
}

if (require.main === module) {
  main(process.argv.slice(2)).then((r) => process.exit(r.ok ? 0 : 1), (e) => {
    console.error(e.message);
    process.exit(1);
  });
}

module.exports = { main, TEST_CHAINS };
