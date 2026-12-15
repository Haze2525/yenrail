// A node that fails after a payment is sent must not turn a payment that went through into an error, and must
// never lead to a second payment. Seen on Polygon on 2026-12-14: right after the payment was sent, every node the
// server used failed the read that followed (one answered 403, one was switched off), the server answered 500,
// and the buyer's screen said "refused" for a paid invoice.
const { expect } = require("chai");
const { ethers, network } = require("hardhat");
const Yenrail = require("../sdk/yenrail.js");
const { createCheckout } = require("../server/checkout.cjs");
const { FailoverProvider } = require("../server/rpc.cjs");
const { yen } = require("./helpers.cjs");

/** The hardhat provider, with reads about sent transactions failing while `state.down` (or for `state.fails` calls). */
function flaky(base, state) {
  return new Proxy(base, {
    get(t, k) {
      if (k === "getTransactionReceipt" || k === "getTransaction") {
        return async (...a) => {
          if (state.down || state.fails-- > 0) throw Object.assign(new Error("server response 403 Forbidden"), { code: "SERVER_ERROR" });
          return t[k](...a);
        };
      }
      const v = t[k];
      return typeof v === "function" ? v.bind(t) : v;
    },
  });
}

describe("Sending survives nodes that fail", () => {
  let token, splitter, buyer, shop, gas, project;
  const code = async (p) => {
    try {
      await p;
    } catch (e) {
      return e.code;
    }
    return "no_error";
  };

  beforeEach(async () => {
    [buyer, shop, gas, project] = await ethers.getSigners();
    token = await (await ethers.getContractFactory("MockToken")).deploy();
    await token.mint(buyer.address, yen(10000));
    splitter = await (await ethers.getContractFactory("PaySplitter")).deploy();
  });

  const setup = (state, extra = {}) => {
    const checkout = createCheckout(
      Object.assign(
        { token: token.target, tokenName: "JPY Coin", tokenVersion: "1", decimals: 18, chainId: 31337, symbol: "JPYC", payee: shop.address, provider: flaky(ethers.provider, state), gasWallet: gas, splitter: splitter.target, fee: "5", feeRecipient: project.address, sentWaitMs: 5 },
        extra,
      ),
    );
    const pay = async (inv) => {
      const v = await checkout.get(inv.id);
      const sdk = Yenrail({ token: token.target, tokenName: "JPY Coin", tokenVersion: "1", decimals: 18, chainId: 31337, provider: network.provider, account: buyer.address });
      const d = await sdk.signSplit({ splitter: splitter.target, orderId: inv.id, payee: shop.address, amount: v.amount, fee: "5", feeRecipient: project.address });
      return { invoiceId: inv.id, payer: d.payer, validBefore: d.validBefore, sig: d.sig };
    };
    return { checkout, pay };
  };

  it("reads that fail right after sending: the payment is reported paid, once", async () => {
    const state = { down: false, fails: 0 };
    const { checkout, pay } = setup(state);
    const inv = await checkout.createInvoice({ amount: "100" });
    const body = await pay(inv);
    state.fails = 4; // the node refuses the next reads about the transaction, then answers
    const paid = await checkout.submit(body);
    expect(paid.status).to.equal("paid");
    expect(await token.balanceOf(shop.address)).to.equal(yen(95));
    expect(await token.balanceOf(project.address)).to.equal(yen(5));
  });

  it("the reply is lost: the invoice says it is on its way, the next look finds it paid, and a second submit sends nothing", async () => {
    const state = { down: false, fails: 0 };
    const { checkout, pay } = setup(state, { sentTries: 2 });
    const inv = await checkout.createInvoice({ amount: "100" });
    const body = await pay(inv);
    const nonceBefore = await ethers.provider.getTransactionCount(gas.address);
    state.down = true;
    expect(await code(checkout.submit(body))).to.equal("pending");
    // the buyer presses again while the node is still down: no second transaction
    expect(await code(checkout.submit(body))).to.equal("pending");
    expect(await ethers.provider.getTransactionCount(gas.address)).to.equal(nonceBefore + 1);
    state.down = false;
    // the page asks again (GET /invoice/:id reads it back): paid
    const res = await fetchInvoice(checkout, inv.id);
    expect(res.status).to.equal("paid");
    expect(res.sending).to.equal(null);
    expect((await checkout.submit(body)).status).to.equal("paid");
    expect(await ethers.provider.getTransactionCount(gas.address)).to.equal(nonceBefore + 1);
    expect(await token.balanceOf(shop.address)).to.equal(yen(95));
  });

  it("while it is on its way the buyer's page sees `sending`, not an open invoice to pay again", async () => {
    const state = { down: false, fails: 0 };
    const { checkout, pay } = setup(state, { sentTries: 1 });
    const inv = await checkout.createInvoice({ amount: "100" });
    const body = await pay(inv);
    state.down = true;
    expect(await code(checkout.submit(body))).to.equal("pending");
    const res = await fetchInvoice(checkout, inv.id);
    expect(res.status).to.equal("open");
    expect(res.sending).to.match(/^0x[0-9a-f]{64}$/);
  });
});

/** GET /invoice/:id through the checkout's own handler (what the buyer's page asks). */
async function fetchInvoice(checkout, id) {
  return new Promise((ok, fail) => {
    const req = { method: "GET", url: "/invoice/" + id, headers: {}, socket: { remoteAddress: "127.0.0.1" }, on() {} };
    let body = "";
    const res = {
      statusCode: 200, headers: {},
      setHeader(k, v) { this.headers[k] = v; },
      getHeader(k) { return this.headers[k]; },
      end(b) {
        body += b || "";
        try { ok(JSON.parse(body)); } catch (e) { fail(new Error("not JSON: " + body)); }
      },
      write(b) { body += b; },
    };
    Promise.resolve(checkout.handler(req, res)).catch(fail);
  });
}

describe("FailoverProvider: a node's refusal goes to the next node, the chain's answer does not", () => {
  const node = (fn) => ({ calls: 0, async _send(payload) { this.calls++; return fn(payload); }, destroy() {} });
  const result = (payload, value) => [{ id: payload.id, result: value }];
  const error = (payload, code, message) => [{ id: payload.id, error: { code, message } }];
  const make = (nodes) => new FailoverProvider(["http://a.invalid", "http://b.invalid"], 137, { nodes });

  it("an HTTP 403 from the first node: the second answers", async () => {
    const a = node(() => { throw Object.assign(new Error("server response 403 Forbidden"), { code: "SERVER_ERROR" }); });
    const b = node((p) => result(p, "0x10"));
    expect(await make([a, b]).send("eth_blockNumber", [])).to.equal("0x10");
    expect(a.calls).to.equal(1);
  });

  it("a node's limit (an older block it does not keep, a log range): the second answers", async () => {
    const a = node((p) => error(p, -32602, "Archive requests require a personal token"));
    const b = node((p) => result(p, "0x20"));
    expect(await make([a, b]).send("eth_call", [{}, "0x1"])).to.equal("0x20");
    const c = node((p) => error(p, 35, "ranges over 100 blocks are not supported on free plan"));
    const d = node((p) => result(p, []));
    expect(await make([c, d]).send("eth_getLogs", [{}])).to.deep.equal([]);
  });

  it("as the SDK's EIP-1193 provider (the marketplace's reads): a refusal moves on, and a revert keeps its data", async () => {
    const { eip1193Of } = require("../server/rpc.cjs");
    const c = node((p) => error(p, 35, "ranges over 100 blocks are not supported on free plan"));
    const d = node((p) => result(p, [{ blockNumber: "0x1" }]));
    expect(await eip1193Of(make([c, d])).request({ method: "eth_getLogs", params: [{}] })).to.deep.equal([{ blockNumber: "0x1" }]);
    const reverting = node((p) => [{ id: p.id, error: { code: 3, message: "execution reverted", data: "0x1f2a2005" } }]);
    let err = null;
    try {
      await eip1193Of(make([reverting, node((p) => result(p, "0x"))])).request({ method: "eth_call", params: [{}, "latest"] });
    } catch (e) {
      err = e;
    }
    const find = (o, depth = 0) => !!o && depth < 6 && (o === "0x1f2a2005" || (typeof o === "object" && ["data", "error", "cause", "info", "originalError"].some((k) => find(o[k], depth + 1))));
    expect(find(err), "the SDK finds the revert data where it looks (sdk revertData)").to.equal(true);
  });

  it("a revert is the chain's answer: the second node is not asked", async () => {
    const a = node((p) => error(p, 3, "execution reverted: FiatToken: transfer amount exceeds balance"));
    const b = node((p) => result(p, "0x"));
    let err = null;
    try {
      await make([a, b]).send("eth_call", [{}, "latest"]);
    } catch (e) {
      err = e;
    }
    expect(err).to.not.equal(null);
    expect(b.calls).to.equal(0);
  });

  it("a transaction the next node already has counts as sent", async () => {
    const raw = "0x02f86b";
    const a = node(() => { throw new Error("timeout"); });
    const b = node((p) => error(p, -32000, "already known"));
    expect(await make([a, b]).send("eth_sendRawTransaction", [raw])).to.equal(ethers.keccak256(raw));
  });

  it("a node that did not answer at all is asked last for a while", async () => {
    const a = node(() => { throw new Error("down"); });
    const b = node((p) => result(p, "0x1"));
    const p = make([a, b]);
    await p.send("eth_blockNumber", []);
    await p.send("eth_chainId", []);
    expect(a.calls).to.equal(1);
  });
});
