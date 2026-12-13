// Every store answers the same calls the same way: memory, one JSON file, SQLite, and PostgreSQL (when PG_URL is set).
// And a checkout on a database keeps its invoices, events and address counter across a restart.
const { expect } = require("chai");
const { ethers, network } = require("hardhat");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const Yenrail = require("../sdk/yenrail.js");
const { createCheckout } = require("../server/checkout.cjs");
const { memoryKv, fileKv, scoped } = require("../server/kv.cjs");
const { sqliteKv } = require("../server/kv-sqlite.cjs");
const { postgresKv } = require("../server/kv-postgres.cjs");
const { xpubFromPhrase } = require("../server/receiving.cjs");
const { yen } = require("./helpers.cjs");

const tmp = (name) => path.join(fs.mkdtempSync(path.join(os.tmpdir(), "yenrail-")), name);
const PG_URL = process.env.PG_URL; // for example postgres://postgres:test@127.0.0.1:55439/postgres
let pool = null;
const pg = () => {
  if (!pool) pool = new (require("pg").Pool)({ connectionString: PG_URL, max: 5 });
  return pool;
};

const stores = {
  memory: async () => ({ kv: memoryKv(), close: () => {} }),
  file: async () => {
    const kv = fileKv(tmp("store.json"), { delayMs: 1 });
    return { kv, close: () => kv.flush() };
  },
  sqlite: async () => {
    const kv = sqliteKv(tmp("store.db"));
    return { kv, close: () => kv.close() };
  },
  postgres: async () => {
    const table = "yenrail_test_" + Math.random().toString(36).slice(2, 10);
    const kv = postgresKv(pg(), { table });
    await kv.init();
    return { kv, close: () => pg().query(`DROP TABLE ${table}`) };
  },
};

describe("Stores: the same answers from memory, a file, SQLite and PostgreSQL", () => {
  after(async () => {
    if (pool) await pool.end();
    pool = null;
  });

  for (const [name, open] of Object.entries(stores)) {
    const run = name === "postgres" && !PG_URL ? it.skip : it;
    run(`${name}: get, set, del, list by prefix, values kept apart from the caller's`, async () => {
      const { kv, close } = await open();
      try {
        expect(await kv.get("inv_1")).to.equal(null);
        const v = { id: "inv_1", amount: "1200", nested: { memo: "日本語 ' \" \\ ; -- %_" }, list: [1, 2] };
        await kv.set("inv_1", v);
        v.amount = "changed after set";
        const got = await kv.get("inv_1");
        expect(got).to.deep.equal({ id: "inv_1", amount: "1200", nested: { memo: "日本語 ' \" \\ ; -- %_" }, list: [1, 2] });
        got.amount = "changed after get";
        expect((await kv.get("inv_1")).amount).to.equal("1200");
        await kv.set("inv_1", { id: "inv_1", amount: "1300" }); // replaces
        expect(await kv.get("inv_1")).to.deep.equal({ id: "inv_1", amount: "1300" });
        await kv.set("inv_2", { id: "inv_2" });
        await kv.set("inv", { id: "inv" });
        await kv.set("invx", { id: "invx" });
        await kv.set("lnk_1", { id: "lnk_1" });
        await kv.set("a:inv_9", { id: "inv_9" });
        await kv.set("in%", { id: "in%" }); // a prefix is not a pattern
        const ids = async (p) => (await kv.list(p)).map((x) => x.id).sort();
        expect(await ids("inv_")).to.deep.equal(["inv_1", "inv_2"]);
        expect(await ids("inv")).to.deep.equal(["inv", "inv_1", "inv_2", "invx"]);
        expect(await ids("in%")).to.deep.equal(["in%"]);
        expect(await ids("zzz")).to.deep.equal([]);
        expect(await ids()).to.have.length(7);
        // a part of the store, as a checkout takes it
        const part = scoped(kv, "a:");
        expect(await part.get("inv_9")).to.deep.equal({ id: "inv_9" });
        await part.set("evt_1", { id: "evt_1" });
        expect((await part.list("inv_")).map((x) => x.id)).to.deep.equal(["inv_9"]);
        expect((await part.list()).map((x) => x.id).sort()).to.deep.equal(["evt_1", "inv_9"]);
        await part.del("evt_1");
        expect(await kv.get("a:evt_1")).to.equal(null);
        await kv.del("inv_1");
        await kv.del("never-there");
        expect(await kv.get("inv_1")).to.equal(null);
        expect(await ids("inv_")).to.deep.equal(["inv_2"]);
      } finally {
        await close();
      }
    });
  }

  it("sqlite: what was written is there after the file is closed and opened again, and in a backup", async () => {
    const file = tmp("store.db");
    const a = sqliteKv(file);
    a.set("inv_1", { id: "inv_1", amount: "1200" });
    a.backup(file + ".bak");
    a.close();
    const b = sqliteKv(file);
    expect(b.get("inv_1")).to.deep.equal({ id: "inv_1", amount: "1200" });
    b.close();
    const c = sqliteKv(file + ".bak");
    expect(c.list("inv_")).to.have.length(1);
    c.close();
  });

  (PG_URL ? it : it.skip)("postgres: one server holds the lock and writes; the standby waits and takes over when it stops", async () => {
    const kv = postgresKv(pg());
    const name = "test-" + Math.random().toString(36).slice(2);
    const first = await kv.leader(name);
    let waiting = false;
    let second = null;
    const p = kv.leader(name, { retryMs: 30, onWaiting: () => (waiting = true) }).then((l) => (second = l));
    await new Promise((ok) => setTimeout(ok, 150));
    expect(waiting).to.equal(true);
    expect(second).to.equal(null);
    await first.release();
    await p;
    expect(second).to.not.equal(null);
    await second.release();
    expect(() => postgresKv(pg(), { table: "kv; drop table x" })).to.throw(/plain lower-case name/);
  });
});

describe("A checkout on a database keeps everything across a restart", () => {
  let token, splitter, buyer, shop, gas, project;
  const phrase = "test test test test test test test test test test test junk";
  const make = (store) =>
    createCheckout({
      token: token.target, tokenName: "JPY Coin", tokenVersion: "1", decimals: 18, chainId: 31337, symbol: "JPYC",
      payeeKey: xpubFromPhrase(phrase), provider: ethers.provider, gasWallet: gas, splitter: splitter.target, fee: "1", feeRecipient: project.address,
      apiKey: "api-key-for-tests-0123456789", fromBlock: 0, verifyEveryMs: 0, store,
    });
  const payIt = async (checkout, inv) => {
    const v = checkout.publicView(inv);
    const d = await Yenrail({ token: token.target, tokenName: "JPY Coin", tokenVersion: "1", decimals: 18, chainId: 31337, provider: network.provider, account: buyer.address, pollMs: 5 }).signSplit({ splitter: v.splitter, orderId: inv.id, payee: v.payee, amount: v.amount, fee: v.fee, feeRecipient: v.feeRecipient });
    return checkout.submit({ invoiceId: inv.id, payer: d.payer, validBefore: d.validBefore, sig: d.sig });
  };
  beforeEach(async () => {
    [buyer, shop, gas, project] = await ethers.getSigners();
    token = await (await ethers.getContractFactory("MockToken")).deploy();
    splitter = await (await ethers.getContractFactory("PaySplitter")).deploy();
    await token.mint(buyer.address, yen(100000));
  });
  after(async () => {
    if (pool) await pool.end().catch(() => {});
    pool = null;
  });

  const scenario = async (open, reopen) => {
    const a = await open();
    const first = make(scoped(a.kv, "shop:"));
    await new Promise((ok) => setTimeout(ok, 50));
    const paid = await first.createInvoice({ amount: "1200", orderId: "order-1" });
    await payIt(first, paid);
    const open1 = await first.createInvoice({ amount: "800", orderId: "order-2" });
    for (let i = 0; i < 100 && (await first.api.events()).total < 1; i++) await new Promise((ok) => setTimeout(ok, 20));
    if (first.events) first.events.stop();
    const b = await reopen(a);
    try {
      const second = make(scoped(b.kv, "shop:"));
      const list = await second.api.payments({ limit: 100 });
      expect(list.data.map((p) => [p.orderId, p.status]).sort()).to.deep.equal([["order-1", "paid"], ["order-2", "open"]]);
      expect((await second.api.events({ type: "payment.paid" })).total).to.equal(1);
      // the address counter went on: the next invoice does not reuse an address
      const next = await second.createInvoice({ amount: "100" });
      expect(new Set([paid.payee, open1.payee, next.payee]).size).to.equal(3);
      expect(next.payeeIndex).to.equal(2);
      expect((await second.api.verify()).problems).to.deep.equal([]);
    } finally {
      await b.close();
    }
  };

  it("sqlite", async () => {
    const file = tmp("shop.db");
    await scenario(
      async () => ({ kv: sqliteKv(file) }),
      async (a) => {
        a.kv.close();
        const kv = sqliteKv(file);
        return { kv, close: () => kv.close() };
      },
    );
  });

  (PG_URL ? it : it.skip)("postgres", async () => {
    const table = "yenrail_test_" + Math.random().toString(36).slice(2, 10);
    const openPg = async () => {
      const kv = postgresKv(pg(), { table });
      await kv.init();
      return { kv, close: () => pg().query(`DROP TABLE ${table}`) };
    };
    await scenario(openPg, openPg);
  });
});
