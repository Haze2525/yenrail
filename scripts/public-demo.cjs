// A demo anyone can open without cloning anything: a small shop on Polygon Amoy (a test network) that takes the
// official testnet JPYC through the contracts already deployed there. Testnet tokens have no value.
//
//   node scripts/public-demo.cjs            http://127.0.0.1:8790   (Japanese; ?lang=en)
//
// A visitor picks a product and pays either with "the demo buyer" (a testnet key this server holds, standing in
// for a wallet: it signs the same single message a wallet would) or with their own wallet (testnet JPYC from
// https://faucet.jpyc.co.jp/). Then they can refund it. The shop's read-only dashboard is linked from the page.
//
// It needs four testnet-only keys, in the environment or in .env.testnet (scripts/testnet.cjs keys):
//   OPERATOR  pays the gas (Amoy POL, https://faucet.polygon.technology/). Holds no tokens
//   PAYER     the demo buyer (testnet JPYC)
//   PAYEE     the demo shop's wallet. A real shop's key is never on its server: here it is, so that the page can
//             show a refund and so that the tokens go round (what the shop and the fee wallet hold goes back to the buyer)
//   PAYER2    the fee wallet (1 JPYC per payment)
// PORT, HOST, AMOY_RPC (comma-separated), SPLITTER (if PaySplitter was built again and sits at another address), TRUST_PROXY (how many proxies stand in front: the client address is read
// that far from the right of X-Forwarded-For), DEMO_PER_HOUR (payments and refunds an hour for everyone, default 12: each costs about 0.01 Amoy POL).
// DEMO_MINIMAL=1 serves the demo buyer's flow only: no SDK file, no public pay routes, no dashboard (the page
// hides "pay with my own wallet" and the dashboard link). What stays public is the page, the receipt and JSON.
// This server refuses to start on any chain but Amoy.
const fs = require("node:fs");
const http = require("node:http");
const path = require("node:path");
const crypto = require("node:crypto");
const { ethers } = require("ethers");
const { createCheckout } = require("../server/checkout.cjs");

const ROOT = path.join(__dirname, "..");
const CHAIN = 80002;
const JPYC = "0xE7C3D8C9a439feDe00D2600032D5dB0Be71C3c29";
const SPLITTER = "0xe49916034ffe87Ad2F38CC651538297A2b91ED78"; // PaySplitter on Amoy
const EXPLORER = "https://amoy.polygonscan.com/";
const PORT = Number(process.env.PORT || 8790);
const HOST = process.env.HOST || "127.0.0.1";
const RPCS = (process.env.AMOY_RPC || "https://polygon-amoy.gateway.tenderly.co,https://polygon-amoy-bor-rpc.publicnode.com,https://polygon-amoy.drpc.org").split(",");
const TRUST_PROXY = Number(process.env.TRUST_PROXY || 0);
const PER_HOUR = Number(process.env.DEMO_PER_HOUR || 12);
const MINIMAL = process.env.DEMO_MINIMAL === "1";
const PER_CLIENT = 8; // actions that cost gas, per client, in ten minutes
const GAS_FLOOR = ethers.parseEther("0.03");
const yen = (n) => ethers.parseUnits(String(n), 18);
const human = (v) => ethers.formatUnits(v, 18).replace(/\.0$/, "");

// Prices live on the server; the browser only names a product.
const PRODUCTS = [
  { id: "voice-pack", title: "Voice sample pack (30 lines)", titleJa: "ボイスサンプル集（30 本）", price: "120" },
  { id: "bgm", title: "Loopable BGM, 3 tracks", titleJa: "ループ BGM 3 曲", price: "80" },
  { id: "tip", title: "Tip", titleJa: "投げ銭", price: "10" },
];

function loadKeys() {
  const o = {};
  const file = path.join(ROOT, ".env.testnet");
  const lines = fs.existsSync(file) ? fs.readFileSync(file, "utf8").split(/\r?\n/) : [];
  for (const k of ["OPERATOR", "PAYER", "PAYEE", "PAYER2"]) {
    const fromFile = lines.map((l) => l.match(/^(\w+)=(0x[0-9a-fA-F]{64})$/)).find((m) => m && m[1] === k);
    const v = process.env[k] || (fromFile && fromFile[2]);
    if (!/^0x[0-9a-fA-F]{64}$/.test(v || "")) throw new Error(`${k} is missing: a testnet-only key in the environment or in .env.testnet (node scripts/testnet.cjs keys)`);
    o[k] = v;
  }
  return o;
}

async function main() {
  const keys = loadKeys();
  let provider = null;
  for (const url of RPCS) {
    const p = new ethers.JsonRpcProvider(url, CHAIN, { staticNetwork: true, cacheTimeout: -1 });
    if (await p.send("eth_chainId", []).then((id) => Number(id) === CHAIN, () => false)) {
      provider = p;
      break;
    }
  }
  if (!provider) throw new Error("Cannot reach Polygon Amoy (set AMOY_RPC)");
  const gas = new ethers.Wallet(keys.OPERATOR, provider);
  const buyer = new ethers.Wallet(keys.PAYER, provider);
  const shop = new ethers.Wallet(keys.PAYEE, provider);
  const feeWallet = new ethers.Wallet(keys.PAYER2, provider);
  // PaySplitter has no constructor arguments, so its address is fixed by its bytecode (scripts/testnet-shop.cjs put it there)
  const splitter = ethers.getAddress(process.env.SPLITTER || SPLITTER);
  if ((await provider.getCode(splitter)) === "0x") throw new Error(`PaySplitter is not at ${splitter} on Amoy: run node scripts/testnet-shop.cjs run once, and give its address as SPLITTER`);
  const token = new ethers.Contract(JPYC, [
    "function balanceOf(address) view returns (uint256)",
    "function transferWithAuthorization(address from,address to,uint256 value,uint256 validAfter,uint256 validBefore,bytes32 nonce,uint8 v,bytes32 r,bytes32 s)",
  ], gas);
  const tokenDomain = { name: "JPY Coin", version: "1", chainId: CHAIN, verifyingContract: JPYC };
  const AUTH = [{ name: "from", type: "address" }, { name: "to", type: "address" }, { name: "value", type: "uint256" }, { name: "validAfter", type: "uint256" }, { name: "validBefore", type: "uint256" }, { name: "nonce", type: "bytes32" }];

  const apiKey = crypto.randomBytes(24).toString("base64url"); // never leaves this process
  const readKey = crypto.randomBytes(24).toString("base64url"); // shown on the page: the dashboard, read-only
  const sales = []; // newest first, for the page
  const checkout = createCheckout({
    payee: shop.address, token: JPYC, tokenName: "JPY Coin", tokenVersion: "1", decimals: 18, chainId: CHAIN, symbol: "JPYC",
    provider, gasWallet: gas, splitter, fee: "1", feeRecipient: feeWallet.address,
    apiKey, readKey, dashboard: !MINIMAL, shopName: "Yenrail demo shop (Amoy)", explorer: EXPLORER + "tx/", confirmations: 2,
    rateLimit: { perMinute: 60, trustProxy: TRUST_PROXY },
    onPaid: (inv) => {
      sales.unshift({ id: inv.id, product: inv.orderId, amount: inv.amount, payer: inv.payer, txHash: inv.txHash, at: Date.now(), refundTx: null });
      sales.length = Math.min(sales.length, 20);
    },
  });
  checkout.watch(5000);

  // ───────── limits: every payment and refund costs this server's testnet gas ─────────
  const clientOf = (req) => {
    const fwd = String(req.headers["x-forwarded-for"] || "").split(",").map((s) => s.trim()).filter(Boolean);
    return (TRUST_PROXY > 0 && fwd.length >= TRUST_PROXY ? fwd[fwd.length - TRUST_PROXY] : req.socket.remoteAddress) || "unknown";
  };
  const perClient = new Map();
  let hour = [];
  const spend = (req) => {
    const now = Date.now();
    hour = hour.filter((t) => now - t < 3600000);
    if (hour.length >= PER_HOUR) throw fail(429, "busy", "The demo has made its payments for this hour. Try again later.", "このデモの 1 時間ぶんの回数を使い切りました。少し後でもう一度どうぞ。");
    const k = clientOf(req);
    const mine = (perClient.get(k) || []).filter((t) => now - t < 600000);
    if (mine.length >= PER_CLIENT) throw fail(429, "too_many", "That is enough for ten minutes. Try again a little later.", "10 分ぶんの回数を使い切りました。少し後でもう一度どうぞ。");
    mine.push(now);
    perClient.set(k, mine);
    hour.push(now);
    if (perClient.size > 5000) for (const [key, v] of perClient) if (!v.some((t) => now - t < 600000)) perClient.delete(key);
  };
  const fail = (status, code, message, messageJa) => Object.assign(new Error(message), { status, code, messageJa });
  // one transaction of the gas wallet at a time from this file (the checkout keeps its own order for its own)
  let lock = Promise.resolve();
  const oneAtATime = (fn) => {
    const run = lock.then(fn);
    lock = run.catch(() => {});
    return run;
  };
  const gasOk = async () => (await provider.getBalance(gas.address)) >= GAS_FLOOR;

  // ───────── the demo buyer: what a wallet does, done here with a testnet key ─────────
  let base = "";
  const internal = crypto.randomBytes(16).toString("hex"); // marks this server's own calls to its pay routes
  const local = async (method, p, body) => {
    const r = await fetch(base + p, { method, headers: { "content-type": "application/json", "x-demo-internal": internal }, body: body ? JSON.stringify(body) : undefined });
    const j = await r.json();
    if (!r.ok) throw fail(r.status, (j.error && j.error.code) || "error", (j.error && j.error.message) || "The payment did not go through");
    return j;
  };
  async function payAsDemoBuyer(invoiceId) {
    const v = await local("GET", `/pay/invoice/${encodeURIComponent(invoiceId)}`);
    if (v.status === "paid") return v;
    if ((await token.balanceOf(buyer.address)) < yen(v.amount)) {
      await recycle(true);
      if ((await token.balanceOf(buyer.address)) < yen(v.amount)) throw fail(503, "buyer_empty", "The demo buyer is out of testnet JPYC for now.", "デモの買い手の試験用 JPYC が切れています。");
    }
    const validBefore = (await provider.getBlock("latest")).timestamp + 1800;
    const nonce = ethers.keccak256(ethers.AbiCoder.defaultAbiCoder().encode(["address", "bytes32", "address", "uint256"], [v.payee, ethers.id(invoiceId), v.feeRecipient, yen(v.fee)]));
    const sig = ethers.Signature.from(await buyer.signTypedData({ name: v.tokenName, version: v.tokenVersion, chainId: v.chainId, verifyingContract: v.token }, { ReceiveWithAuthorization: AUTH }, { from: buyer.address, to: v.splitter, value: yen(v.amount), validAfter: 0, validBefore, nonce }));
    return local("POST", "/pay/submit", { invoiceId, payer: buyer.address, validBefore: String(validBefore), sig: { v: sig.v, r: sig.r, s: sig.s } });
  }

  // ───────── the tokens go round: what the shop and the fee wallet hold returns to the demo buyer ─────────
  async function moveBack(from, value) {
    const validBefore = (await provider.getBlock("latest")).timestamp + 1800;
    const nonce = ethers.hexlify(ethers.randomBytes(32));
    const sig = ethers.Signature.from(await from.signTypedData(tokenDomain, { TransferWithAuthorization: AUTH }, { from: from.address, to: buyer.address, value, validAfter: 0, validBefore, nonce }));
    const tx = await token.transferWithAuthorization(from.address, buyer.address, value, 0, validBefore, nonce, sig.v, sig.r, sig.s);
    await tx.wait(1);
  }
  const KEEP = yen(300); // the shop keeps this much, so a refund of a visitor's own payment can still be paid
  async function recycle(force) {
    if (!(await gasOk())) return;
    const low = (await token.balanceOf(buyer.address)) < yen(400);
    if (!force && !low) return;
    const fees = await token.balanceOf(feeWallet.address);
    if (fees >= yen(5) || (force && fees > 0n)) await moveBack(feeWallet, fees);
    const held = await token.balanceOf(shop.address);
    const spare = force ? held - yen(120) : held - KEEP;
    if (spare >= yen(10)) await moveBack(shop, spare);
  }
  const timer = setInterval(() => oneAtATime(() => recycle(false)).catch((e) => console.error("[recycle]", e.shortMessage || e.message)), 120000);
  timer.unref();

  // ───────── http ─────────
  const page = fs.readFileSync(path.join(ROOT, "demo", "public.html"), "utf8");
  const sdk = fs.readFileSync(path.join(ROOT, "sdk", "yenrail.js"));
  const send = (res, status, body, type) => {
    res.writeHead(status, { "content-type": type || "application/json; charset=utf-8", "cache-control": "no-store", "x-content-type-options": "nosniff", "referrer-policy": "no-referrer" });
    res.end(typeof body === "string" || Buffer.isBuffer(body) ? body : JSON.stringify(body));
  };
  const readJson = (req) => new Promise((resolve) => {
    let raw = "";
    req.on("data", (c) => {
      raw += c;
      if (raw.length > 4000) req.destroy();
    });
    req.on("end", () => {
      try {
        resolve(JSON.parse(raw || "{}"));
      } catch (e) {
        resolve({});
      }
    });
  });
  let cached = { at: 0, value: null };
  const state = async () => {
    if (Date.now() - cached.at < 4000) return cached.value;
    const [b, s, f, g] = await Promise.all([token.balanceOf(buyer.address), token.balanceOf(shop.address), token.balanceOf(feeWallet.address), provider.getBalance(gas.address)]);
    cached = { at: Date.now(), value: { buyer: { address: buyer.address, jpyc: human(b), pol: ethers.formatEther(await provider.getBalance(buyer.address)) }, shop: { address: shop.address, jpyc: human(s) }, fee: { address: feeWallet.address, jpyc: human(f) }, gas: { address: gas.address, pol: Number(ethers.formatEther(g)).toFixed(3), low: g < GAS_FLOOR }, sales } };
    return cached.value;
  };

  const server = http.createServer(async (req, res) => {
    const url = req.url || "/";
    const p = url.split("?")[0];
    try {
      if (req.method === "GET" && (p === "/" || p === "/index.html")) return send(res, 200, page, "text/html; charset=utf-8");
      if (req.method === "GET" && p === "/yenrail.js" && !MINIMAL) return send(res, 200, sdk, "text/javascript; charset=utf-8");
      if (req.method === "GET" && p === "/healthz") return send(res, 200, { ok: true });
      if (req.method === "GET" && p === "/demo/config") return send(res, 200, { products: PRODUCTS, chainId: CHAIN, token: JPYC, splitter, explorer: EXPLORER, readKey: MINIMAL ? null : readKey, ownWallet: !MINIMAL, faucet: "https://faucet.jpyc.co.jp/" });
      if (req.method === "GET" && p === "/demo/state") return send(res, 200, await state());
      if (req.method === "POST" && p === "/demo/order") {
        const wanted = (await readJson(req)).product;
        const product = PRODUCTS.find((x) => x.id === wanted);
        if (!product) throw fail(404, "no_product", "Unknown product");
        const inv = await checkout.createInvoice({ amount: product.price, orderId: product.id, memo: product.title, taxRate: 10, expiresInMinutes: 30 });
        return send(res, 200, { invoice: inv.id });
      }
      if (req.method === "POST" && p === "/demo/pay") {
        const { invoice } = await readJson(req);
        if (!(await gasOk())) throw fail(503, "gas_low", "The demo's gas wallet is out of testnet POL for now.", "このデモのガス代（試験用の POL）が切れています。");
        spend(req);
        const paid = await oneAtATime(() => payAsDemoBuyer(String(invoice)));
        cached.at = 0;
        return send(res, 200, { status: paid.status, txHash: paid.txHash });
      }
      if (req.method === "POST" && p === "/demo/refund") {
        const { invoice } = await readJson(req);
        const sale = sales.find((x) => x.id === String(invoice));
        if (!sale) throw fail(404, "not_found", "No such payment in this demo", "このデモの支払いに見つかりません。");
        if (sale.refundTx) return send(res, 200, { status: "refunded", txHash: sale.refundTx });
        if (!(await gasOk())) throw fail(503, "gas_low", "The demo's gas wallet is out of testnet POL for now.", "このデモのガス代（試験用の POL）が切れています。");
        spend(req);
        const done = await oneAtATime(async () => {
          // The server prepares the transfer back to the payer the chain recorded; the shop's wallet signs it. A real
          // shop signs on its owner's machine (scripts/refund.cjs, or the dashboard with the shop's wallet)
          const refund = await checkout.createRefund({ payment: sale.id, reason: "Demo refund" });
          const signature = await shop.signTypedData(refund.sign.domain, refund.sign.types, refund.sign.message);
          return checkout.submitRefund(refund.id, { signature });
        });
        sale.refundTx = done.txHash;
        cached.at = 0;
        return send(res, 200, { status: done.status, txHash: done.txHash, amount: done.amount });
      }
      if (p === "/pay" || p.startsWith("/pay/")) {
        // the visitor's own wallet: the same public routes any shop serves. A submitted payment costs this server gas
        const own = req.headers["x-demo-internal"] === internal; // the demo buyer's payment, already counted
        if (MINIMAL && !own && !(req.method === "GET" && /^\/pay\/invoice\/[^/]+\/receipt$/.test(p))) return send(res, 404, { error: { code: "not_found", message: "Not found" } });
        if (!own && req.method === "POST" && (p === "/pay/submit" || p === "/pay/reserve")) {
          if (!(await gasOk())) throw fail(503, "gas_low", "The demo's gas wallet is out of testnet POL for now.");
          spend(req);
        }
        req.url = url.slice(4) || "/";
        return checkout.handler(req, res);
      }
      send(res, 404, { error: { code: "not_found", message: "Not found" } });
    } catch (e) {
      if (!e.status) console.error("[demo]", e.shortMessage || e.message);
      send(res, e.status || 500, { error: { code: e.code || "server_error", message: e.status ? e.message : "Server error", messageJa: e.messageJa || null } });
    }
  });
  server.requestTimeout = 120000;
  await new Promise((ok) => server.listen(PORT, HOST, ok));
  base = `http://127.0.0.1:${server.address().port}`;
  const st = await state();
  console.log(`Yenrail demo on Polygon Amoy: http://${HOST === "0.0.0.0" ? "127.0.0.1" : HOST}:${server.address().port}`);
  console.log(`gas wallet ${gas.address} POL ${st.gas.pol} | demo buyer JPYC ${st.buyer.jpyc} | shop JPYC ${st.shop.jpyc} | fee wallet JPYC ${st.fee.jpyc}`);
  if (st.gas.low) console.log("The gas wallet is low: payments are refused until it has Amoy POL (https://faucet.polygon.technology/)");
  return { server, port: server.address().port, stop: () => new Promise((ok) => { clearInterval(timer); server.close(ok); }) };
}

if (require.main === module) {
  main().catch((e) => {
    console.error(String(e.shortMessage || e.message || e));
    process.exit(1);
  });
}
module.exports = { main, PRODUCTS };
