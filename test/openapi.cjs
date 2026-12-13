// docs/openapi.json describes exactly what the checkout serves: every path in it answers, every API route the handler
// has is in it, and the file on disk is what scripts/build-openapi.cjs makes.
const { expect } = require("chai");
const { ethers } = require("hardhat");
const fs = require("node:fs");
const http = require("node:http");
const path = require("node:path");
const { createCheckout } = require("../server/checkout.cjs");
const { build } = require("../scripts/build-openapi.cjs");

describe("OpenAPI description", () => {
  const KEY = "api-key-for-tests-0123456789";
  let base, close;
  before(async () => {
    const [, shop, gas, project] = await ethers.getSigners();
    const token = await (await ethers.getContractFactory("MockToken")).deploy();
    const splitter = await (await ethers.getContractFactory("PaySplitter")).deploy();
    const checkout = createCheckout({ token: token.target, tokenName: "JPY Coin", tokenVersion: "1", decimals: 18, chainId: 31337, symbol: "JPYC", payee: shop.address, provider: ethers.provider, gasWallet: gas, splitter: splitter.target, fee: "1", feeRecipient: project.address, apiKey: KEY, walletUrl: "https://wallet.example/", fromBlock: 0, verifyEveryMs: 0 });
    const server = http.createServer((req, res) => checkout.handler(req, res));
    await new Promise((ok) => server.listen(0, "127.0.0.1", ok));
    base = `http://127.0.0.1:${server.address().port}`;
    close = () => server.close();
  });
  after(() => close());

  it("the file on disk is the one the builder makes, and it is well formed", () => {
    const spec = build();
    const onDisk = JSON.parse(fs.readFileSync(path.join(__dirname, "..", "docs", "openapi.json"), "utf8"));
    expect(onDisk).to.deep.equal(JSON.parse(JSON.stringify(spec)));
    expect(spec.openapi).to.match(/^3\.0\./);
    // every $ref points at something
    const refs = JSON.stringify(spec).match(/#\/components\/[a-zA-Z]+\/[A-Za-z]+/g);
    for (const r of new Set(refs)) {
      const [, , kind, name] = r.split("/");
      expect(spec.components[kind][name], r).to.be.an("object");
    }
    // every path parameter in a path is declared
    for (const [p, ops] of Object.entries(spec.paths)) for (const o of Object.values(ops)) for (const name of p.match(/\{(\w+)\}/g) || []) expect((o.parameters || []).some((x) => x.in === "path" && `{${x.name}}` === name), p).to.equal(true);
  });

  it("every path in the description is served, with a key where it says so", async () => {
    const spec = build();
    const unknown = ["No such API route (see docs/API.md)", "Not found"];
    for (const [p, ops] of Object.entries(spec.paths)) {
      for (const [method, o] of Object.entries(ops)) {
        const url = base + p.replace(/\{id\}/g, "inv_" + "0".repeat(32));
        const open = Array.isArray(o.security) && o.security.length === 0;
        const r = await fetch(url, { method: method.toUpperCase(), headers: Object.assign({ "content-type": "application/json" }, open ? {} : { authorization: "Bearer " + KEY }), body: method === "post" ? "{}" : undefined });
        const text = await r.text();
        let message = "";
        try {
          message = JSON.parse(text).error.message;
        } catch (e) { /* not an error body */ }
        expect(unknown.includes(message), `${method.toUpperCase()} ${p} -> ${r.status} ${message}`).to.equal(false);
        expect(r.status, `${method.toUpperCase()} ${p}`).to.not.equal(500);
        if (!open) expect((await fetch(url, { method: method.toUpperCase(), headers: { "content-type": "application/json" }, body: method === "post" ? "{}" : undefined })).status, `${method.toUpperCase()} ${p} without a key`).to.equal(401);
      }
    }
  });

  it("every API route the handler has is in the description", () => {
    const src = fs.readFileSync(path.join(__dirname, "..", "server", "checkout.cjs"), "utf8");
    const described = new Set(Object.keys(build().paths));
    const found = new Set();
    for (const m of src.matchAll(/path === "(\/v1\/[a-z/]+)"/g)) found.add(m[1]);
    for (const m of src.matchAll(/\/\^\\\/v1\\\/([a-z]+)\\\/\(\[\^\/\]\+\)(?:\\\/([a-z]+))?\$\//g)) found.add(`/v1/${m[1]}/{id}${m[2] ? "/" + m[2] : ""}`);
    expect(found.size).to.be.greaterThan(15);
    for (const route of found) expect(described.has(route), route).to.equal(true);
    for (const route of described) if (route.startsWith("/v1/")) expect(found.has(route), route).to.equal(true);
  });
});
