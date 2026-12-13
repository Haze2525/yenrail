// The shop's subscription server: plan, the buyer's two signatures, a collection each period, misses, cancellations.
const { expect } = require("chai");
const { ethers } = require("hardhat");
const { time } = require("@nomicfoundation/hardhat-network-helpers");
const { createSubscriptions } = require("../server/subscriptions.cjs");
const { xpubFromPhrase } = require("../server/receiving.cjs");
const { yen } = require("./helpers.cjs");
const http = require("node:http");
const { verifyWebhook } = require("../server/checkout.cjs");

const PHRASE = "test test test test test test test test test test test junk";
const MONTH = 30 * 86400;

describe("Subscription server (a template for monthly plans)", () => {
  let token, contract, buyer, gas, project, other, events;
  const make = (extra = {}) =>
    createSubscriptions(Object.assign({ contract: contract.target, token: token.target, tokenName: "JPY Coin", tokenVersion: "1", decimals: 18, chainId: 31337, symbol: "JPYC",
      payeeKey: xpubFromPhrase(PHRASE), provider: ethers.provider, gasWallet: gas, fee: "5", feeRecipient: project.address,
      onEvent: (type, s, x) => events.push(type + (x && x.period != null ? `:${x.period}` : "")) }, extra));
  const sign = (signer, t) => signer.signTypedData(t.domain, t.types, t.message);
  async function subscribe(subs, signer = buyer, plan = { amount: "980", interval: "month", periods: 3 }) {
    const s = await subs.createPlan(plan);
    const p = await subs.prepare({ subscriptionId: s.id, payer: signer.address });
    return subs.begin({ subscriptionId: s.id, mandateSig: await sign(signer, p.mandate), permitSig: await sign(signer, p.permit) });
  }

  beforeEach(async () => {
    [buyer, gas, project, other] = await ethers.getSigners();
    token = await (await ethers.getContractFactory("MockToken")).deploy();
    contract = await (await ethers.getContractFactory("Subscriptions")).deploy();
    await token.mint(buyer.address, yen(100000));
    events = [];
  });

  it("two signatures begin it and pay the first month to an address of its own; each month is collected once", async () => {
    const subs = make();
    const s = await subscribe(subs);
    expect(s.status).to.equal("active");
    expect(await token.balanceOf(s.payee)).to.equal(yen(975));
    expect(await token.balanceOf(project.address)).to.equal(yen(5));
    await subs.tick();
    expect(await token.balanceOf(s.payee)).to.equal(yen(975)); // nothing twice
    await time.increase(MONTH);
    await subs.tick();
    expect(await token.balanceOf(s.payee)).to.equal(yen(975 * 2));
    await time.increase(MONTH);
    await subs.tick();
    await time.increase(MONTH);
    await subs.tick();
    expect((await subs.get(s.id)).status).to.equal("completed");
    expect(events).to.deep.equal(["subscription.begun", "subscription.collected:0", "subscription.collected:1", "subscription.collected:2", "subscription.completed"]);
  });

  it("a month without balance is tried during its grace, then missed for good; the next month is collected", async () => {
    const subs = make();
    const s = await subscribe(subs);
    await token.connect(buyer).transfer(other.address, await token.balanceOf(buyer.address));
    await time.increase(MONTH);
    await subs.tick();
    expect((await subs.get(s.id)).lastError).to.match(/balance/);
    await time.increase(4 * 86400); // past the 3-day grace
    await subs.tick();
    expect((await subs.get(s.id)).missed).to.deep.equal([1]);
    await token.connect(other).transfer(buyer.address, yen(5000));
    await time.increase(MONTH - 4 * 86400);
    await subs.tick();
    const after = await subs.get(s.id);
    expect(after.collected.map((c) => c.period)).to.deep.equal([0, 2]);
    expect(await token.balanceOf(buyer.address)).to.equal(yen(5000 - 980));
    expect(events).to.include("subscription.missed:1");
  });

  it("the buyer cancels with one signature and pays no gas; nothing is collected after", async () => {
    const subs = make();
    const s = await subscribe(subs);
    const ethBefore = await ethers.provider.getBalance(buyer.address);
    const req = await subs.cancelRequest(s.id);
    const sig = await sign(buyer, req);
    const forged = await sign(other, req);
    let code = null;
    try {
      await subs.cancelBySig({ subscriptionId: s.id, by: buyer.address, deadline: req.message.deadline, sig: forged });
    } catch (e) {
      code = e.code;
    }
    expect(code).to.equal("rejected");
    expect((await subs.cancelBySig({ subscriptionId: s.id, by: buyer.address, deadline: req.message.deadline, sig })).status).to.equal("cancelled");
    expect(await ethers.provider.getBalance(buyer.address)).to.equal(ethBefore);
    await time.increase(MONTH);
    await subs.tick();
    expect(await token.balanceOf(s.payee)).to.equal(yen(975));
  });

  it("the shop cancels through its gas wallet; a cancellation sent on chain by the buyer is noticed", async () => {
    const subs = make();
    const a = await subscribe(subs);
    expect((await subs.cancel(a.id)).status).to.equal("cancelled");
    const b = await subscribe(subs);
    await contract.connect(buyer).cancel([b.plan.token, b.plan.payer, b.plan.payee, b.plan.amount, b.plan.feeRecipient, b.plan.fee, b.plan.start, b.plan.interval, b.plan.grace, b.plan.periods, b.plan.ref, b.plan.canceller]);
    await time.increase(MONTH);
    await subs.tick();
    expect((await subs.get(b.id)).status).to.equal("cancelled");
    expect(await token.balanceOf(b.payee)).to.equal(yen(975));
  });

  it("a mandate signed by another wallet is refused before anything is sent", async () => {
    const subs = make();
    const s = await subs.createPlan({ amount: "980", interval: "month" });
    const p = await subs.prepare({ subscriptionId: s.id, payer: buyer.address });
    let code = null;
    try {
      await subs.begin({ subscriptionId: s.id, mandateSig: await sign(other, p.mandate), permitSig: await sign(buyer, p.permit) });
    } catch (e) {
      code = e.code;
    }
    expect(code).to.equal("rejected");
    expect(await token.balanceOf(buyer.address)).to.equal(yen(100000));
  });

  it("a stranger who sends the buyer's signatures first, or collects a month, changes nothing: the buyer is shown as paying", async () => {
    const subs = make();
    const s = await subs.createPlan({ amount: "980", interval: "month", periods: 3 });
    const p = await subs.prepare({ subscriptionId: s.id, payer: buyer.address });
    const mandateSig = await sign(buyer, p.mandate);
    const permitSig = await sign(buyer, p.permit);
    // the stranger copies both signatures from the pending transaction and sends them first (anyone may)
    const m = p.mandate.message.plan;
    const plan = [m.token, m.payer, m.payee, m.amount, m.feeRecipient, m.fee, m.start, m.interval, m.grace, m.periods, m.ref, m.canceller];
    const ps = ethers.Signature.from(permitSig);
    await contract.connect(other).begin(plan, p.mandate.message.deadline, mandateSig, { value: p.permit.message.value, deadline: p.permit.message.deadline, v: ps.v, r: ps.r, s: ps.s });
    const begun = await subs.begin({ subscriptionId: s.id, mandateSig, permitSig });
    expect(begun.status).to.equal("active");
    expect(begun.collected.map((c) => c.period)).to.deep.equal([0]);
    expect(await token.balanceOf(begun.payee)).to.equal(yen(975));
    // the next month the stranger calls collect before the shop's server does
    await time.increase(MONTH);
    await contract.connect(other).collect(plan);
    await subs.tick();
    await time.increase(4 * 86400); // past the grace: an uncollected month would be noted as missed here
    await subs.tick();
    const after = await subs.get(s.id);
    expect(after.collected.map((c) => c.period)).to.deep.equal([0, 1]);
    expect(after.missed).to.deep.equal([]);
    expect(await token.balanceOf(begun.payee)).to.equal(yen(975 * 2));
    expect(events).to.deep.equal(["subscription.begun", "subscription.collected:0", "subscription.collected:1"]);
  });

  it("each subscription gets its own receiving address, apart from the checkout's range", async () => {
    const subs = make();
    const a = await subs.createPlan({ amount: "980", interval: "month" });
    const b = await subs.createPlan({ amount: "980", interval: "month" });
    expect(a.payee).to.not.equal(b.payee);
    expect(a.payeeIndex).to.equal(0);
  });

  it("a second subscription adds to the allowance instead of replacing it: both keep being collected", async () => {
    const subs = make();
    const a = await subscribe(subs, buyer, { amount: "980", interval: "month", periods: 3 });
    const b = await subscribe(subs, buyer, { amount: "500", interval: "month", periods: 3 });
    for (let i = 0; i < 2; i++) {
      await time.increase(MONTH);
      await subs.tick();
    }
    expect((await subs.get(a.id)).collected.length).to.equal(3);
    expect((await subs.get(b.id)).collected.length).to.equal(3);
    expect(await token.balanceOf(a.payee)).to.equal(yen(975 * 3));
    expect(await token.balanceOf(b.payee)).to.equal(yen(495 * 3));
  });

  it("a long plan is covered for all its periods (a weekly plan past its 12th week)", async () => {
    const subs = make();
    const s = await subscribe(subs, buyer, { amount: "300", interval: "week", periods: 20 });
    for (let i = 0; i < 15; i++) {
      await time.increase(7 * 86400);
      await subs.tick();
    }
    const after = await subs.get(s.id);
    expect(after.collected.length).to.equal(16);
    expect(after.missed).to.deep.equal([]);
  });

  it("two begin requests at once: one transaction, both answers active", async () => {
    const subs = make();
    const s = await subs.createPlan({ amount: "980", interval: "month" });
    const p = await subs.prepare({ subscriptionId: s.id, payer: buyer.address });
    const body = { subscriptionId: s.id, mandateSig: await sign(buyer, p.mandate), permitSig: await sign(buyer, p.permit) };
    const [x, y] = await Promise.all([subs.begin(body), subs.begin(body)]);
    expect(x.status).to.equal("active");
    expect(y.status).to.equal("active");
    expect(await token.balanceOf(s.payee)).to.equal(yen(975));
    expect(events.filter((e) => e === "subscription.begun")).to.have.length(1);
  });

  it("refuses a store it cannot list (nothing would ever be collected)", async () => {
    let code = null;
    try {
      make({ store: { get: () => null, set: () => {} } });
    } catch (e) {
      code = e.code;
    }
    expect(code).to.equal("bad_config");
  });

  it("one customer's subscriptions share one address of their own", async () => {
    const subs = make();
    const a = await subscribe(subs, buyer, { amount: "980", interval: "month", periods: 3, customer: "user-9" });
    const b = await subscribe(subs, buyer, { amount: "500", interval: "month", periods: 3, customer: "user-9" });
    const c = await subs.createPlan({ amount: "500", interval: "month", customer: "user-10" });
    expect(a.payee).to.equal(b.payee);
    expect(c.payee).to.not.equal(a.payee);
    expect(await token.balanceOf(a.payee)).to.equal(yen(975 + 495));
  });

  it("webhooks are kept in the store until delivered: what failed is sent after a restart, signed, once", async () => {
    const SECRET = "whsec_subscriptions_test_secret";
    let failing = true;
    const got = [];
    let failed = 0;
    const server = http.createServer((req, res) => {
      let raw = "";
      req.on("data", (c) => (raw += c));
      req.on("end", () => {
        if (failing) {
          failed++;
          res.writeHead(500);
          return res.end();
        }
        got.push({ ok: verifyWebhook(raw, req.headers["yenrail-signature"], SECRET), type: JSON.parse(raw).type, id: JSON.parse(raw).id });
        res.writeHead(200);
        res.end();
      });
    });
    await new Promise((ok) => server.listen(0, "127.0.0.1", ok));
    const url = `http://127.0.0.1:${server.address().port}/hook`;
    const recs = new Map();
    const store = { get: (id) => recs.get(id) || null, set: (id, v) => void recs.set(id, JSON.parse(JSON.stringify(v))), list: (p) => [...recs.values()].filter((v) => !p || String(v.id).startsWith(p)) };
    const until = async (fn) => {
      for (let i = 0; i < 100 && !(await fn()); i++) await new Promise((ok) => setTimeout(ok, 50));
    };
    try {
      const opts = { store, webhooks: [{ url, secret: SECRET }], webhookRetryMs: [300], webhookGuard: async () => true };
      const subs = make(opts);
      await subscribe(subs);
      await until(() => failed >= 2);
      expect(failed).to.equal(2); // begun and the first month, each tried once and failed
      subs.events.stop(); // the process goes down before its retry
      expect(await subs.events.pending()).to.equal(2);
      failing = false;
      const again = make(opts); // a new process on the same store
      const stop = again.watch(60000);
      await until(async () => got.length >= 2 && (await again.events.pending()) === 0);
      stop();
      expect(got.map((g) => g.type).sort()).to.deep.equal(["subscription.begun", "subscription.collected"]);
      expect(got.every((g) => g.ok)).to.equal(true);
      expect(await again.events.pending()).to.equal(0);
      const listed = await again.events.list({});
      expect(listed.data.map((e) => e.deliveries[0].status)).to.deep.equal(["ok", "ok"]);
      await new Promise((ok) => setTimeout(ok, 400));
      expect(got.length).to.equal(2); // the first process's timer was stopped: nothing twice
    } finally {
      server.close();
    }
  });

  it("refuses bad plans", async () => {
    const subs = make();
    for (const bad of [{ amount: "3", interval: "month" }, { amount: "980", interval: "fortnight" }, { amount: "980", interval: "month", periods: 0 }]) {
      let code = null;
      try {
        await subs.createPlan(bad);
      } catch (e) {
        code = e.code;
      }
      expect(code).to.match(/^bad_/);
    }
  });

  it("a separate canceller, or none: a leaked gas wallet then cannot end subscriptions", async () => {
    const own = make({ canceller: other });
    const a = await subscribe(own);
    expect(a.plan.canceller).to.equal(other.address);
    expect((await own.cancel(a.id)).status).to.equal("cancelled");
    const sealed = make({ canceller: null });
    const b = await subscribe(sealed);
    expect(b.plan.canceller).to.equal(ethers.ZeroAddress);
    let code = null;
    try {
      await sealed.cancel(b.id);
    } catch (e) {
      code = e.code;
    }
    expect(code).to.equal("no_canceller");
    // the gas wallet holds no power over that plan on chain either
    const c = new ethers.Contract(contract.target, ["function cancel((address,address,address,uint256,address,uint256,uint64,uint32,uint32,uint32,bytes32,address))"], gas);
    const p = b.plan;
    let reverted = false;
    try {
      await (await c.cancel([p.token, p.payer, p.payee, p.amount, p.feeRecipient, p.fee, p.start, p.interval, p.grace, p.periods, p.ref, p.canceller])).wait();
    } catch (e) {
      reverted = true;
    }
    expect(reverted).to.equal(true);
  });
});
