#!/usr/bin/env node
// Makes a ready-to-run shop from a template:
//   node scripts/init.cjs <template> <folder>        e.g.  node scripts/init.cjs cart ../my-shop
//   node scripts/init.cjs --list
// The folder gets the template's server and page, app.cjs (a small HTTP server that serves both), .env.example
// (names only, no secrets), .gitignore (keeps .env out of git) and package.json. Then:
//   cd <folder> && npm install && cp .env.example .env   (fill it in)  && npm start
// Try it on the Amoy testnet first (CHAIN_ID=80002).
const fs = require("node:fs");
const path = require("node:path");

const ROOT = path.join(__dirname, "..");
const TEMPLATES = {
  "one-time": { about: "products, one signature each", uses: ["SPLITTER"] },
  cart: { about: "several products and quantities in one payment", uses: ["SPLITTER"] },
  tip: { about: "pay what you want (tips, donations)", uses: ["SPLITTER"] },
  invoice: { about: "invoices with a due date, paid from a link", uses: ["SPLITTER"] },
  credits: { about: "top-up credits spent inside your app", uses: ["SPLITTER"] },
  download: { about: "paid downloads, served only after the chain shows the payment", uses: ["SPLITTER"] },
  subscription: { about: "monthly or weekly plans, cancel with one signature", uses: ["SUBSCRIPTIONS"] },
  installments: { about: "one price in equal monthly parts", uses: ["SUBSCRIPTIONS"] },
  escrow: {
    about: "work made to order: the money waits in the contract until the buyer accepts", uses: ["ESCROW"], pages: ["seller.html"], store: true,
    // the buyer's wallet opens the deal and the seller signs with their own wallet: no gas wallet, no receiving key
    chainOpts: { gasOptional: true, payeeOptional: true },
    env: [
      "SELLER=                   # the seller's own wallet address (they sign the terms with it; it receives the work's pay)",
      "SELLER_TOKEN=             # the seller page's key (20+ characters): open /seller.html#key=<this>",
    ],
  },
};

function fail(msg) {
  console.error(msg);
  process.exit(1);
}

function main(argv) {
  if (argv[0] === "--list" || !argv.length) {
    console.log("Templates:");
    for (const [k, v] of Object.entries(TEMPLATES)) console.log(`  ${k.padEnd(13)} ${v.about}`);
    console.log("\nUsage: node scripts/init.cjs <template> <folder>");
    return;
  }
  const [name, dir] = argv;
  const t = TEMPLATES[name];
  if (!t) fail(`Unknown template "${name}". node scripts/init.cjs --list`);
  if (!dir) fail("Give a folder: node scripts/init.cjs " + name + " <folder>");
  const out = path.resolve(dir);
  if (fs.existsSync(out) && fs.readdirSync(out).length) fail(`${out} is not empty; give a new folder`);
  fs.mkdirSync(path.join(out, "public"), { recursive: true });
  const read = (p) => fs.readFileSync(path.join(ROOT, p), "utf8");
  const write = (p, s) => fs.writeFileSync(path.join(out, p), s);

  // the server: requires point at the yenrail package instead of this repository's folders
  const fix = (s) => s
    .replace(/require\("(?:\.\.\/)+server\/([a-z-]+)\.cjs"\)/g, 'require("yenrail/$1")')
    .replace(/require\("(?:\.\.\/)+sdk\/yenrail\.js"\)/g, 'require("yenrail")')
    .replace(/require\("\.\.\/one-time\/server\.cjs"\)/g, 'require("./http-helpers.cjs")')
    .replace(/require\("\.\.\/shop\.cjs"\)/g, 'require("./shop.cjs")');
  write("server.cjs", fix(read(`templates/${name}/server.cjs`)));
  write("shop.cjs", fix(read("templates/shop.cjs")));
  write("http-helpers.cjs", "// json(res, status, value) and body(req): the two helpers the template server uses.\n" + fix(read("templates/one-time/server.cjs")).replace(/^[\s\S]*?(const json = )/m, "$1"));

  // the page: the API under /api, no local test wallets, balances hidden, the passkey wallet from the config
  const page = (file) => read(`templates/${name}/${file}`)
    .replace(new RegExp(`'/${name}/api'`, "g"), "'/api'")
    .replace('<script src="/dev.js"></script>', '<script src="/config.js"></script>')
    .replace(/<p><a href="\/">Templates<\/a><\/p>\n/, "")
    .replace("</head>", "<style>.dev { display: none; }</style>\n</head>");
  for (const file of ["index.html", ...(t.pages || [])]) write("public/" + file, page(file));
  write("public/style.css", read("templates/style.css"));
  write("public/yenrail.js", read("sdk/yenrail.js"));

  write("app.cjs", `// Serves the page and the template's API. node app.cjs (reads .env)
const http = require("node:http");
const fs = require("node:fs");
const path = require("node:path");
const { chainFromEnv, loadEnvFile } = require("yenrail/chain");

loadEnvFile(path.join(__dirname, ".env"));
const chain = chainFromEnv(process.env, ${JSON.stringify(t.chainOpts || {})});
${t.store ? `// orders are kept in data/store.json (one process). For more, give a SQLite or PostgreSQL store (yenrail/kv-sqlite)
const store = require("yenrail/kv").fileKv(path.join(__dirname, "data", "store.json"));
` : ""}const api = require("./server.cjs")(chain, { ${t.store ? "store, " : ""}note: (line) => console.log(new Date().toISOString(), line), onPaid: (x) => console.log("paid", x.id || x.orderId), onEvent: (type, s) => console.log(type, s.id) });
const PUBLIC = path.join(__dirname, "public");
const TYPES = { ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".css": "text/css; charset=utf-8" };
const config = "window.YENRAIL_WALLET_URL = " + JSON.stringify(process.env.WALLET_URL || undefined) + ";\\n";

http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, "http://localhost");
    if (url.pathname.startsWith("/api/")) {
      req.url = url.pathname.slice(4) + url.search;
      return await api(req, res);
    }
    if (url.pathname === "/config.json") { // the template page reads it for its local-only balances
      res.writeHead(200, { "content-type": "application/json", "cache-control": "no-store" });
      return res.end("{}");
    }
    if (url.pathname === "/config.js") {
      res.writeHead(200, { "content-type": TYPES[".js"], "cache-control": "no-store" });
      return res.end(config);
    }
    const file = url.pathname === "/" ? "index.html" : url.pathname.slice(1);
    if (!/^[a-z-]+\\.(html|js|css)$/.test(file)) {
      res.writeHead(404);
      return res.end();
    }
    const body = fs.readFileSync(path.join(PUBLIC, file));
    res.writeHead(200, { "content-type": TYPES[path.extname(file)], "x-content-type-options": "nosniff", "referrer-policy": "no-referrer", "x-frame-options": "DENY" });
    res.end(body);
  } catch (e) {
    if (e.code !== "ENOENT") console.error(e);
    if (!res.headersSent) res.writeHead(e.code === "ENOENT" ? 404 : 500);
    res.end();
  }
}).listen(Number(process.env.PORT || 3000), process.env.HOST || "127.0.0.1", () => console.log("http://" + (process.env.HOST || "127.0.0.1") + ":" + (process.env.PORT || 3000)));
`);

  const env = [
    "# Copy to .env and fill in. Never commit .env (docs/KEY_LEAK.md says what each key can do if it leaks).",
    "RPC_URL=                  # empty: public nodes (server/rpc.cjs DEFAULT_RPC); for real payments your provider's URL first",
    "CHAIN_ID=80002            # 80002 Amoy testnet first; 137 Polygon for real",
    ...(t.chainOpts ? [] : [
      "GAS_WALLET_KEY=           # a fresh wallet that pays gas; keep only a little POL in it",
      "PAYEE_XPUB=               # node node_modules/yenrail/scripts/receiving-key.cjs (an address per order)",
      "# PAYEE=                  # or one fixed receiving address",
    ]),
    "FEE_RECIPIENT=            # where the platform's fee goes (5 JPYC per payment on Polygon; escrow: FEE_RATE in server.cjs)",
    ...t.uses.map((k) => `${k}=`.padEnd(27) + "# the deployed contract's address"),
    ...(t.env || []),
    "WALLET_URL=               # the passkey wallet's URL (leave empty: buyers use a wallet app)",
    "PORT=3000",
    "",
  ].join("\n");
  write(".env.example", env);
  write(".gitignore", ".env\nnode_modules/\ndata/\n*.key\nphrase*.txt\n");
  write("package.json", JSON.stringify({
    name: path.basename(out).toLowerCase().replace(/[^a-z0-9-]/g, "-") || "shop",
    private: true,
    scripts: { start: "node app.cjs" },
    dependencies: { "yenrail": "file:" + path.relative(out, ROOT).split(path.sep).join("/"), ethers: "^6.13.0" },
  }, null, 2) + "\n");
  console.log(`Made ${out} from the "${name}" template.

  cd ${path.relative(process.cwd(), out) || "."}
  npm install
  cp .env.example .env      # fill it in (Amoy testnet first)
  npm start

Edit server.cjs for your products and what happens when a payment arrives.`);
}

if (require.main === module) main(process.argv.slice(2));
module.exports = { main, TEMPLATES };
