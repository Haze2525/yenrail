// Local shop demo: a throwaway chain (Hardhat), a mock JPYC, and a small shop that takes payments with
// server/checkout.cjs and Yenrail.checkoutButton: one signature, 1 JPYC per payment out of what the shop receives. No real funds, no testnet. Everything is gone when it stops.
// A second server plays the passkey wallet's host (wallet/ + a public relay that takes 1 JPYC per payment for the gas).
//   node scripts/shop-demo.cjs   →  shop      http://127.0.0.1:4174   (Japanese: ?lang=ja; a buyer who has no JPYC yet: ?empty=1)
//                                   dashboard http://127.0.0.1:4174/pay/dashboard#key=…  (printed at start; the shop's sales, Stripe-style)
//                                   wallet    http://localhost:4175   (its own origin, so the shop can never reach its passkeys)
//                                   console   http://localhost:4176   (the hosted service: sign in with a passkey, shops and organizations,
//                                                                       a plan paid per member in JPYC; POST /demo/time {days} moves its clock)
// The chain starts two months back and the demo fills it with past sales, so the dashboard has something to show (DEMO_HISTORY=0: none).
const http = require("node:http");
const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const { spawn, spawnSync } = require("node:child_process");
const { ethers } = require("ethers");
const { createCheckout, splitNonce, verifyWebhook } = require("../server/checkout.cjs");
const { createPayRelay } = require("../server/pay-relay.cjs");
const { createHosted } = require("../server/hosted.cjs");

const ROOT = path.join(__dirname, "..");
const PORT = Number(process.env.PORT || 4174);
const WALLET_PORT = Number(process.env.WALLET_PORT || 4175);
const WALLET_URL = `http://localhost:${WALLET_PORT}/`;
const CONSOLE_PORT = Number(process.env.CONSOLE_PORT || 4176);
const CONSOLE_URL = `http://localhost:${CONSOLE_PORT}`;
const CHAIN_PORT = Number(process.env.CHAIN_PORT || 8547);
const RPC = `http://127.0.0.1:${CHAIN_PORT}`;
const HARDHAT = path.join(ROOT, "node_modules", "hardhat", "internal", "cli", "cli.js");
const HISTORY = process.env.DEMO_HISTORY !== "0";
const API_KEY = process.env.API_KEY || process.env.DASHBOARD_KEY || crypto.randomBytes(18).toString("base64url");
const HOOK_SECRET = crypto.randomBytes(18).toString("base64url"); // the demo's own webhook endpoint, /demo/webhook
const DAY = 86400000;

// The shop's catalogue. Prices live on the server; the browser only names a product.
const PRODUCTS = [
  { id: "voice-pack", title: "Online course video (60 min)", titleJa: "オンライン講座の動画（60 分）", price: "1200" },
  { id: "bgm", title: "Loopable BGM, 3 tracks", titleJa: "ループ BGM 3 曲", price: "800" },
  { id: "tip", title: "Tip", titleJa: "投げ銭", price: "100" },
];

async function main() {
  spawnSync(process.execPath, [HARDHAT, "compile"], { cwd: ROOT, stdio: "inherit" });
  const env = Object.assign({}, process.env, HISTORY ? { DEMO_START: new Date(Date.now() - 66 * DAY).toISOString() } : {});
  const chain = spawn(process.execPath, [HARDHAT, "node", "--port", String(CHAIN_PORT)], { cwd: ROOT, stdio: "ignore", env });
  process.on("exit", () => chain.kill());
  process.on("SIGINT", () => process.exit(0));
  process.on("SIGTERM", () => process.exit(0));

  // wait for the chain before making the provider (asked too early, it prints a warning for every try)
  for (let i = 0; i < 200; i++) {
    const up = await fetch(RPC, { method: "POST", headers: { "content-type": "application/json" }, body: '{"jsonrpc":"2.0","id":1,"method":"eth_chainId","params":[]}' }).then((r) => r.ok, () => false);
    if (up) break;
    await new Promise((r) => setTimeout(r, 150));
  }
  const provider = new ethers.JsonRpcProvider(RPC, undefined, { cacheTimeout: -1, staticNetwork: false, pollingInterval: 250 });
  for (let i = 0; ; i++) {
    try {
      await provider.send("eth_chainId", []);
      break;
    } catch (e) {
      if (i > 100) throw new Error("The local chain did not start");
      await new Promise((r) => setTimeout(r, 300));
    }
  }
  const accounts = await provider.send("eth_accounts", []);
  const buyer = accounts[0];
  const shop = accounts[1];
  const gasWallet = await provider.getSigner(5); // pays gas for buyers; never holds tokens
  const deployer = await provider.getSigner(9);
  const project = accounts[2]; // stands in for the project's wallet: 1 JPYC per payment
  const artifact = (name, dir) => JSON.parse(fs.readFileSync(path.join(ROOT, "artifacts", "contracts", dir, `${name}.sol`, `${name}.json`), "utf8"));
  const deploy = async (a) => {
    const c = await new ethers.ContractFactory(a.abi, a.bytecode, deployer).deploy();
    await c.waitForDeployment();
    return c;
  };
  const token = await deploy(artifact("MockToken", "test"));
  const splitter = await deploy(artifact("PaySplitter", ""));
  await (await token.mint(buyer, ethers.parseUnits("5000", 18))).wait();
  const chainId = Number((await provider.getNetwork()).chainId);

  const sales = [];
  const waiting = new Set(); // buyers who signed ahead: the demo's "JPYC arrived" button funds them
  const records = new Map(); // the shop's database; list() lets the dashboard show unpaid invoices and payment links
  const store = { get: (id) => records.get(id) || null, set: (id, v) => void records.set(id, v), list: () => [...records.values()] };
  let seeding = false;
  let liveSince = Infinity; // events about the seeded past are not shown
  const hookLog = [];
  const checkout = createCheckout({
    payee: shop, token: await token.getAddress(), tokenName: "JPY Coin", tokenVersion: "1", decimals: 18, chainId, symbol: "JPYC",
    provider, gasWallet,
    splitter: await splitter.getAddress(), fee: "5", feeRecipient: project,
    relays: [accounts[6]], // the demo's relay (below): its 1 JPYC on a payment link is a fee, not a shortfall
    store, apiKey: API_KEY, shopName: "Voice shop (demo)", walletUrl: WALLET_URL,
    redeem: { wallet: shop }, // the "Back to yen" page: the shop's wallet is the one registered at JPYC EX
    webhooks: [{ url: `http://127.0.0.1:${PORT}/demo/webhook`, secret: HOOK_SECRET }],
    onReserved: (inv) => waiting.add(inv.payer),
    onPaid: (inv) => seeding || sales.push({ id: inv.id, product: inv.orderId, amount: inv.amount, txHash: inv.txHash, at: new Date(inv.paidAt).toISOString() }),
  });

  const send = (res, status, body, type) => {
    res.writeHead(status, { "content-type": type || "application/json; charset=utf-8", "cache-control": "no-store" });
    res.end(typeof body === "string" || Buffer.isBuffer(body) ? body : JSON.stringify(body));
  };
  const readBody = (req) =>
    new Promise((resolve) => {
      let raw = "";
      req.on("data", (c) => (raw += c));
      req.on("end", () => resolve(raw));
    });
  const balOf = async (a) => ethers.formatUnits(await token.balanceOf(a), 18).replace(/\.0$/, "");
  const balances = async () => {
    const bal = balOf;
    return { buyer: await bal(buyer), emptyBuyer: await bal(accounts[3]), shop: await bal(shop), project: await bal(project), relay: await bal(await relaySigner.getAddress()), buyerGas: ethers.formatEther(await provider.getBalance(buyer)) };
  };

  // The passkey wallet's host: the static wallet, its settings, a read-only view of the chain, and a public relay.
  const relaySigner = await provider.getSigner(6); // pays gas for wallet payments, receives 1 JPYC for each
  const relay = createPayRelay({ signer: relaySigner, splitter: await splitter.getAddress(), token: await token.getAddress(), symbol: "JPYC", decimals: 18, minFee: "5" });
  const walletConfig = {
    name: "Demo wallet", chainId, rpcUrl: "/rpc", relayUrl: "/relay", buyUrl: "https://jpyc.co.jp/", historyBlocks: 100000, demoFaucet: "/faucet",
    tokens: [{ address: await token.getAddress(), symbol: "JPYC", name: "JPY Coin", version: "1", decimals: 18 }],
    splitters: [await splitter.getAddress()],
  };
  if (HISTORY) {
    console.log("filling the chain with two months of past sales…");
    seeding = true;
    await seedHistory({ provider, token, splitter, checkout, store, shop, project, gasWallet, relayAddress: await relaySigner.getAddress(), chainId });
    seeding = false;
  }
  liveSince = Date.now();
  checkout.watch(3000); // settles signed-ahead payments when the tokens arrive, and sends webhooks for link payments

  // The hosted service: many shops on one server, each with its own wallet; organizations pay per member into the
  // operator's wallet. Its clock can be moved forward (POST /demo/time) to show a trial running out.
  let demoOffset = 0;
  const operator = accounts[4]; // stands in for the operator's wallet: what organizations pay for their plan
  const hosted = createHosted({
    origin: CONSOLE_URL, rpName: "yenrail (demo)",
    chain: { provider, chainId, token: await token.getAddress(), tokenName: "JPY Coin", tokenVersion: "1", decimals: 18, symbol: "JPYC", splitter: await splitter.getAddress(), historyBlocks: 100000 },
    gasWallet: await provider.getSigner(7), fee: "5", feeRecipient: project, walletUrl: WALLET_URL,
    billing: { payee: operator, seatPrice: "500", trialDays: 14, trialSeats: 5, graceDays: 7 },
    allowPrivateWebhooks: true, now: () => Date.now() + demoOffset,
  });
  hosted.watch(3000);

  const READS = new Set(["eth_chainId", "eth_blockNumber", "eth_getBlockByNumber", "eth_call", "eth_getBalance", "eth_getTransactionReceipt", "eth_getLogs", "eth_getCode", "net_version"]);
  const WALLET_FILES = { "/": "wallet/index.html", "/index.html": "wallet/index.html", "/app.js": "wallet/app.js", "/core.js": "wallet/core.js", "/ethers.umd.min.js": "node_modules/ethers/dist/ethers.umd.min.js" };
  http
    .createServer(async (req, res) => {
      try {
        const url = new URL(req.url, "http://localhost");
        if (url.pathname.startsWith("/relay/")) {
          req.url = req.url.slice("/relay".length);
          return relay.handler(req, res);
        }
        if (url.pathname === "/config.json") return send(res, 200, walletConfig);
        if (req.method === "POST" && url.pathname === "/rpc") {
          const body = JSON.parse((await readBody(req)) || "{}");
          if (!READS.has(body.method)) return send(res, 200, { jsonrpc: "2.0", id: body.id, error: { code: -32601, message: "read-only" } });
          const r = await fetch(RPC, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
          return send(res, 200, await r.text());
        }
        // demo only: test JPYC for a wallet
        if (req.method === "POST" && url.pathname === "/faucet") {
          const { address } = JSON.parse((await readBody(req)) || "{}");
          if (!ethers.isAddress(address || "")) return send(res, 400, { error: "bad address" });
          await (await token.mint(address, ethers.parseUnits("3000", 18))).wait();
          await checkout.settlePending();
          await hosted.billing.settlePending();
          return send(res, 200, { ok: true });
        }
        const file = WALLET_FILES[url.pathname];
        if (file) return send(res, 200, fs.readFileSync(path.join(ROOT, file)), file.endsWith(".js") ? "text/javascript; charset=utf-8" : "text/html; charset=utf-8");
        send(res, 404, { error: "not found" });
      } catch (e) {
        send(res, 500, { error: String((e && e.message) || e) });
      }
    })
    .listen(WALLET_PORT, "127.0.0.1", () => console.log(`wallet host: ${WALLET_URL}`));

  http
    .createServer(async (req, res) => {
      try {
        const url = new URL(req.url, "http://localhost");
        // demo only: move the hosted service's clock forward, to see a trial end and the plan lapse
        if (url.pathname === "/demo/time") {
          if (req.method === "POST") {
            if (req.headers["x-yenrail-console"] !== "1") return send(res, 403, { error: "the console header is required" });
            const { days } = JSON.parse((await readBody(req)) || "{}");
            if (!Number.isFinite(Number(days)) || Number(days) < 0 || Number(days) > 400) return send(res, 400, { error: "days: 0 to 400" });
            demoOffset += Number(days) * DAY;
          }
          return send(res, 200, { offsetDays: demoOffset / DAY, now: new Date(Date.now() + demoOffset).toISOString(), operator: await balOf(operator) });
        }
        return hosted.handler(req, res);
      } catch (e) {
        send(res, 500, { error: String((e && e.message) || e) });
      }
    })
    .listen(CONSOLE_PORT, "127.0.0.1", () => console.log(`console:   ${CONSOLE_URL}/?lang=ja  (operator ${operator})`));

  http
    .createServer(async (req, res) => {
      try {
        const url = new URL(req.url, "http://localhost");
        // the pay button's endpoints (line 1 of the integration)
        if (url.pathname.startsWith("/pay/")) {
          req.url = req.url.slice("/pay".length);
          return checkout.handler(req, res);
        }
        // the demo wallet reads and signs through the local chain (accounts there are unlocked)
        if (req.method === "POST" && url.pathname === "/rpc") {
          const r = await fetch(RPC, { method: "POST", headers: { "content-type": "application/json" }, body: await readBody(req) });
          return send(res, 200, await r.text());
        }
        // the demo's webhook endpoint: what a shop's own server does with the events (check the signature, then act)
        if (req.method === "POST" && url.pathname === "/demo/webhook") {
          const raw = await readBody(req);
          if (!verifyWebhook(raw, req.headers["yenrail-signature"], HOOK_SECRET)) return send(res, 400, { error: "bad signature" });
          const ev = JSON.parse(raw);
          if (Date.parse(ev.createdAt) >= liveSince) {
            hookLog.unshift({ id: ev.id, type: ev.type, payment: ev.data && ev.data.id, amount: ev.data && ev.data.amount, at: ev.createdAt });
            hookLog.length = Math.min(hookLog.length, 20);
            console.log(`webhook: ${ev.type} ${ev.data && ev.data.amount ? ev.data.amount + " JPYC" : ""}`);
          }
          return send(res, 200, { ok: true });
        }
        if (url.pathname === "/api/state") return send(res, 200, { products: PRODUCTS, buyer, emptyBuyer: accounts[3], shop, walletUrl: WALLET_URL, dashboardUrl: "/pay/dashboard#key=" + API_KEY, balances: await balances(), sales, webhooks: hookLog });
        // demo only: the buyer's JPYC arrives (stands in for an issue at JPYC EX and a bank transfer)
        if (req.method === "POST" && url.pathname === "/api/fund") {
          for (const to of new Set([accounts[3], ...waiting])) await (await token.mint(to, ethers.parseUnits("3000", 18))).wait();
          waiting.clear();
          await checkout.settlePending();
          return send(res, 200, { ok: true });
        }
        if (req.method === "POST" && url.pathname === "/api/buy") {
          const { productId, lang } = JSON.parse((await readBody(req)) || "{}");
          const p = PRODUCTS.find((x) => x.id === productId);
          if (!p) return send(res, 404, { error: "unknown product" });
          const inv = await checkout.createInvoice({ amount: p.price, orderId: p.id, memo: lang === "ja" ? p.titleJa : p.title, expiresInMinutes: 15 });
          return send(res, 200, { invoice: inv.id });
        }
        const file = url.pathname === "/" ? "demo/shop.html" : url.pathname === "/yenrail.js" ? "sdk/yenrail.js" : null;
        if (file) return send(res, 200, fs.readFileSync(path.join(ROOT, file)), file.endsWith(".js") ? "text/javascript; charset=utf-8" : "text/html; charset=utf-8");
        send(res, 404, { error: "not found" });
      } catch (e) {
        send(res, 500, { error: String((e && e.message) || e) });
      }
    })
    .listen(PORT, "127.0.0.1", () => {
      console.log(`shop demo: http://127.0.0.1:${PORT}  (chain ${RPC})`);
      console.log(`dashboard: http://127.0.0.1:${PORT}/pay/dashboard#key=${API_KEY}`);
      console.log(`register:  http://127.0.0.1:${PORT}/pay/register#key=${API_KEY}`);
      console.log(`API:       http://127.0.0.1:${PORT}/pay/v1  (Authorization: Bearer ${API_KEY})`);
    });
}

/**
 * Two months of past sales for the dashboard: product payments through checkout invoices, a payment link paid three
 * times, a payment made elsewhere, invoices left to expire, one open and one signed ahead. Every paid one is a real
 * splitter payment on the local chain, at a past time (the chain was started a month back).
 */
async function seedHistory({ provider, token, splitter, checkout, store, shop, project, gasWallet, relayAddress, chainId }) {
  let seed = 20261212;
  const rand = () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const now = Date.now();
  const today = new Date(now).setHours(0, 0, 0, 0);
  const tokenAddress = await token.getAddress();
  const splitterAddress = await splitter.getAddress();
  const domain = { name: "JPY Coin", version: "1", chainId, verifyingContract: tokenAddress };
  const types = { ReceiveWithAuthorization: ["from:address", "to:address", "value:uint256", "validAfter:uint256", "validBefore:uint256", "nonce:bytes32"].map((x) => ({ name: x.split(":")[0], type: x.split(":")[1] })) };
  // buyers sign with keys of their own (no gas: the shop's gas wallet sends every payment)
  const buyers = Array.from({ length: 48 }, () => ethers.Wallet.createRandom());
  for (const b of buyers) await (await token.mint(b.address, ethers.parseUnits("100000", 18))).wait();
  const validBefore = BigInt(Math.floor(now / 1000) + 2 * 86400);
  const pay = async (t, buyer, refString, amount, feeRecipient) => {
    const value = ethers.parseUnits(amount, 18);
    const fee = ethers.parseUnits("1", 18);
    const from = await buyer.getAddress();
    const nonce = splitNonce(shop, refString, feeRecipient, fee);
    const sig = ethers.Signature.from(await buyer.signTypedData(domain, types, { from, to: splitterAddress, value, validAfter: 0, validBefore, nonce }));
    await provider.send("evm_setNextBlockTimestamp", [Math.floor(t / 1000)]);
    const tx = await splitter.connect(gasWallet).pay({ token: tokenAddress, payer: from, payee: shop, amount: value, ref: ethers.id(refString), feeRecipient, fee }, { validAfter: 0, validBefore, v: sig.v, r: sig.r, s: sig.s });
    await tx.wait();
    return tx.hash;
  };
  const backdate = async (id, createdAt, minutes) => {
    const rec = await store.get(id);
    Object.assign(rec, { createdAt, expiresAt: createdAt + minutes * 60000 });
    await store.set(id, rec);
  };
  // new buyers keep arriving, and a few early ones come back often
  let known = 0;
  const pickBuyer = () => {
    if (known === 0 || (known < buyers.length && rand() < 0.4)) return buyers[known++];
    return buyers[Math.floor(rand() ** 2.2 * known)];
  };
  const pickProduct = () => {
    const x = rand();
    return x < 0.36 ? PRODUCTS[0] : x < 0.66 ? PRODUCTS[1] : PRODUCTS[2];
  };
  const plan = [];
  for (let day = 63; day >= 0; day--) {
    const start = today - day * DAY;
    const weekend = [0, 6].includes(new Date(start).getDay()) ? 0.8 : 0;
    const n = Math.floor(0.3 + ((63 - day) / 63) * 2.6 + weekend + rand());
    for (let k = 0; k < n; k++) {
      const t = start + (9 + rand() * 14) * 3600000;
      if (t < now - 10 * 60000) plan.push({ t, kind: "invoice" });
    }
  }
  const link = await checkout.createLink({ amount: "3000", memo: "ボイス 1 本の依頼（30 秒まで）" });
  const linkAt = today - 20 * DAY + 11 * 3600000;
  (await store.get(link.id)).createdAt = linkAt;
  plan.push({ t: today - 18 * DAY + 20.5 * 3600000, kind: "link", buyer: buyers[1], ref: link.id });
  plan.push({ t: today - 9 * DAY + 13.2 * 3600000, kind: "link", buyer: buyers[47], ref: link.id });
  plan.push({ t: today - 2 * DAY + 21.7 * 3600000, kind: "link", buyer: buyers[1], ref: `${link.id}#1` });
  plan.push({ t: today - 6 * DAY + 16.4 * 3600000, kind: "other", buyer: buyers[46], ref: "wallet-link-" + crypto.randomBytes(6).toString("hex") });
  plan.sort((a, b) => a.t - b.t);
  for (const p of plan) {
    if (p.kind === "invoice") {
      const product = pickProduct();
      const inv = await checkout.createInvoice({ amount: product.price, orderId: product.id, memo: product.titleJa, expiresInMinutes: 15 });
      await backdate(inv.id, p.t - (1 + rand() * 4) * 60000, 15);
      const txHash = await pay(p.t, pickBuyer(), inv.id, product.price, project);
      await checkout.confirm({ invoiceId: inv.id, txHash });
    } else {
      await pay(p.t, p.buyer, p.ref, p.kind === "link" ? "3000" : "500", relayAddress);
    }
  }
  // invoices nobody paid: the buyer left at the pay button
  for (const day of [41, 27, 15, 8, 3]) {
    const product = pickProduct();
    const inv = await checkout.createInvoice({ amount: product.price, orderId: product.id, memo: product.titleJa, expiresInMinutes: 15 });
    await backdate(inv.id, today - day * DAY + (10 + rand() * 10) * 3600000, 15);
  }
  // back to the present
  await provider.send("evm_setNextBlockTimestamp", [Math.floor(Date.now() / 1000)]);
  await provider.send("evm_mine", []);
  // one open invoice, and one buyer who signed ahead and is waiting for their JPYC
  await checkout.createInvoice({ amount: "800", orderId: "bgm", memo: PRODUCTS[1].titleJa, expiresInMinutes: 15 });
  const late = await provider.getSigner(18);
  const inv = await checkout.createInvoice({ amount: "1200", orderId: "voice-pack", memo: PRODUCTS[0].titleJa, expiresInMinutes: 1440 });
  const from = await late.getAddress();
  const vb = BigInt(Math.floor(Date.now() / 1000) + 86400);
  const sig = ethers.Signature.from(await late.signTypedData(domain, types, { from, to: splitterAddress, value: ethers.parseUnits("1200", 18), validAfter: 0, validBefore: vb, nonce: inv.nonce }));
  await checkout.reserve({ invoiceId: inv.id, payer: from, validBefore: vb.toString(), sig: { v: sig.v, r: sig.r, s: sig.s } });
  console.log(`  ${plan.length} past payments, 5 expired invoices, 1 open, 1 signed ahead`);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
