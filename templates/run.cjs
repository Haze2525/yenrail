// Runs the templates on a throwaway local chain (Hardhat) with a mock JPYC. No real money, no testnet.
//   node templates/run.cjs   →  http://127.0.0.1:4180
// The shop's receiving key is the test phrase ("test test … junk"): every order and subscription is paid to its own address.
const http = require("node:http");
const fs = require("node:fs");
const path = require("node:path");
const { spawn, spawnSync } = require("node:child_process");
const { ethers } = require("ethers");
const { xpubFromPhrase } = require("../server/receiving.cjs");

const ROOT = path.join(__dirname, "..");
const PORT = Number(process.env.PORT || 4180);
const CHAIN_PORT = Number(process.env.CHAIN_PORT || 8550);
const RPC = `http://127.0.0.1:${CHAIN_PORT}`;
const HARDHAT = path.join(ROOT, "node_modules", "hardhat", "internal", "cli", "cli.js");
const MORE = ["cart", "tip", "installments", "invoice", "credits", "download", "any-coin"];
const NAMES = ["one-time", "subscription", "escrow", ...MORE];
const TEST_PHRASE = "test test test test test test test test test test test junk";

async function main() {
  spawnSync(process.execPath, [HARDHAT, "compile"], { cwd: ROOT, stdio: "inherit" });
  const chainProc = spawn(process.execPath, [HARDHAT, "node", "--port", String(CHAIN_PORT)], { cwd: ROOT, stdio: "ignore" });
  process.on("exit", () => chainProc.kill());
  process.on("SIGINT", () => process.exit(0));
  process.on("SIGTERM", () => process.exit(0));
  const provider = new ethers.JsonRpcProvider(RPC, undefined, { cacheTimeout: -1, pollingInterval: 250 });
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
  const deployer = await provider.getSigner(9);
  const artifact = (name, dir = "") => JSON.parse(fs.readFileSync(path.join(ROOT, "artifacts", "contracts", dir, `${name}.sol`, `${name}.json`), "utf8"));
  const deploy = async (a, ...args) => {
    const c = await new ethers.ContractFactory(a.abi, a.bytecode, deployer).deploy(...args);
    await c.waitForDeployment();
    return c.getAddress();
  };
  const token = await deploy(artifact("MockToken", "test"));
  const splitter = await deploy(artifact("PaySplitter"));
  const escrow = await deploy(artifact("ServiceEscrow"), token, ethers.parseUnits("100000", 18), ethers.ZeroAddress, 0);
  const subscriptions = await deploy(artifact("Subscriptions"));
  const coinPay = await deploy(artifact("CoinPay")); // the chain's coin and plain tokens (templates/any-coin)
  const weth = await deploy(artifact("MockCoin", "test"), "Wrapped Ether", "WETH", 18);
  await (await new ethers.Contract(weth, ["function mint(address,uint256)"], deployer).mint(accounts[0], ethers.parseUnits("5", 18))).wait();
  const tokenC = new ethers.Contract(token, ["function mint(address,uint256)", "function transfer(address,uint256) returns (bool)", "function balanceOf(address) view returns (uint256)"], deployer);
  await (await tokenC.mint(accounts[0], ethers.parseUnits("50000", 18))).wait();
  const chainId = Number((await provider.getNetwork()).chainId);

  const chain = {
    provider, rpcUrl: RPC, chainId, token, tokenName: "JPY Coin", tokenVersion: "1", decimals: 18,
    gasWallet: await provider.getSigner(5), // pays gas; holds no tokens
    feeRecipient: accounts[2], payeeKey: xpubFromPhrase(TEST_PHRASE), splitter, escrow, subscriptions, coinPay, weth, coinSymbol: "POL",
  };
  const SELLER_TOKEN = "local-seller-key-" + require("node:crypto").randomBytes(8).toString("hex"); // the escrow seller page's key, this run only
  const events = [];
  const note = (line) => events.unshift(new Date().toLocaleTimeString() + "  " + line) && events.splice(30);
  const apps = {
    "one-time": require("./one-time/server.cjs")(chain, { onPaid: (inv) => note(`paid ${inv.amount} JPYC for ${inv.orderId} to ${inv.payee}`) }),
    subscription: require("./subscription/server.cjs")(chain, { onEvent: (type, s, x) => note(`${type}${x && x.period != null ? " (period " + x.period + ")" : ""} ${s.id}`) }),
    escrow: require("./escrow/server.cjs")(chain, { seller: accounts[1], sellerToken: SELLER_TOKEN, onPaid: (o) => note(`escrow deal ${o.dealId} for ${o.orderId}`) }),
  };
  for (const name of MORE) apps[name] = require(`./${name}/server.cjs`)(chain, { note });
  const config = { chainId, token, escrow, subscriptions, splitter, feeRecipient: chain.feeRecipient, sellerToken: SELLER_TOKEN }; // local only

  const send = (res, status, body, type) => {
    res.writeHead(status, { "content-type": type || "application/json; charset=utf-8", "cache-control": "no-store" });
    res.end(typeof body === "string" || Buffer.isBuffer(body) ? body : JSON.stringify(body));
  };
  const readBody = (req) => new Promise((resolve) => {
    let raw = "";
    req.on("data", (c) => (raw += c));
    req.on("end", () => resolve(raw));
  });
  const FILES = { "/": "templates/index.html", "/style.css": "templates/style.css", "/dev.js": "templates/dev.js", "/yenrail.js": "sdk/yenrail.js",
    ...Object.fromEntries(NAMES.map((n) => [`/${n}/`, `templates/${n}/index.html`])), "/escrow/seller.html": "templates/escrow/seller.html" };
  const TYPES = { ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".css": "text/css; charset=utf-8" };

  http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url, "http://localhost");
      const m = url.pathname.match(/^\/([a-z-]+)\/api(\/.*)$/);
      if (m && apps[m[1]]) {
        req.url = m[2] + url.search;
        return await apps[m[1]](req, res);
      }
      // local only: the test accounts sign through the chain itself. Never expose this outside your machine.
      if (req.method === "POST" && url.pathname === "/rpc") {
        const r = await fetch(RPC, { method: "POST", headers: { "content-type": "application/json" }, body: await readBody(req) });
        return send(res, 200, await r.text());
      }
      if (url.pathname === "/config.json") return send(res, 200, config);
      if (req.method === "POST" && url.pathname === "/dev/time") {
        const { days } = JSON.parse((await readBody(req)) || "{}");
        await provider.send("evm_increaseTime", [Math.round(Number(days) * 86400)]);
        await provider.send("evm_mine", []);
        return send(res, 200, { ok: true });
      }
      if (req.method === "POST" && url.pathname === "/dev/empty") {
        // moves the buyer's tokens to account 3 and back later, to show a missed period
        const buyer = await provider.getSigner(0);
        const bal = await tokenC.balanceOf(accounts[0]);
        if (bal > 0n) await (await tokenC.connect(buyer).transfer(accounts[3], bal)).wait();
        else {
          const back = await tokenC.balanceOf(accounts[3]);
          await (await tokenC.connect(await provider.getSigner(3)).transfer(accounts[0], back)).wait();
        }
        return send(res, 200, { ok: true });
      }
      if (url.pathname === "/dev/events") return send(res, 200, events);
      const file = FILES[url.pathname] || FILES[url.pathname + "/"];
      if (file && !FILES[url.pathname]) {
        res.writeHead(302, { location: url.pathname + "/" });
        return res.end();
      }
      if (file) return send(res, 200, fs.readFileSync(path.join(ROOT, file)), TYPES[path.extname(file)]);
      send(res, 404, { error: "not found" });
    } catch (e) {
      console.error(e);
      if (!res.headersSent) send(res, 500, { error: String((e && e.message) || e) });
    }
  }).listen(PORT, "127.0.0.1", () => console.log(`templates: http://127.0.0.1:${PORT}  (chain ${RPC})`));
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
