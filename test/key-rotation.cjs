// Changing a secret without a gap: webhook secrets (signed with both for a while) and API keys (several at once).
const { expect } = require("chai");
const http = require("node:http");
const S = require("../server/shop-api.cjs");
const { createCheckout } = require("../server/checkout.cjs");

describe("key rotation", () => {
  it("verifyWebhook takes several secrets, and a notice signed with two passes either", () => {
    const body = JSON.stringify({ id: "evt_1" });
    const both = S.signWebhook(body, ["whsec_new_0123456789", "whsec_old_0123456789"]);
    expect(both.split(",").filter((x) => x.startsWith("v1=")).length).to.equal(2);
    expect(S.verifyWebhook(body, both, "whsec_new_0123456789")).to.equal(true);
    expect(S.verifyWebhook(body, both, "whsec_old_0123456789")).to.equal(true);
    expect(S.verifyWebhook(body, both, "whsec_someone_else_01")).to.equal(false);
    const oldOnly = S.signWebhook(body, "whsec_old_0123456789");
    expect(S.verifyWebhook(body, oldOnly, ["whsec_new_0123456789", "whsec_old_0123456789"])).to.equal(true);
    expect(S.verifyWebhook(body, oldOnly, ["whsec_new_0123456789"])).to.equal(false);
    expect(S.verifyWebhook(body + " ", both, "whsec_new_0123456789")).to.equal(false);
  });

  it("an endpoint with previousSecret is signed with both", async () => {
    let header = null;
    const srv = http.createServer((req, res) => {
      header = req.headers["yenrail-signature"];
      res.end("ok");
    });
    await new Promise((ok) => srv.listen(0, "127.0.0.1", ok));
    try {
      const hooks = S.createWebhooks(S.checkEndpoints([{ url: `http://127.0.0.1:${srv.address().port}/`, secret: "whsec_new_0123456789", previousSecret: "whsec_old_0123456789" }]));
      await hooks.send({ id: "evt_x", type: "payment.paid", data: {} });
      for (let i = 0; i < 50 && !header; i++) await new Promise((r) => setTimeout(r, 20));
      expect(header.split(",").filter((x) => x.startsWith("v1=")).length).to.equal(2);
    } finally {
      srv.close();
    }
  });

  it("apiKey may be several keys while one is changed; short keys are refused", async () => {
    const base = { token: "0x" + "11".repeat(20), tokenName: "JPY Coin", tokenVersion: "1", decimals: 18, chainId: 31337, payee: "0x" + "22".repeat(20), provider: { getBlockNumber: async () => 0 } };
    const c = createCheckout(Object.assign({}, base, { apiKey: ["new-key-0123456789", "old-key-0123456789"], readKey: "read-key-0123456789" }));
    const ask = (key) => new Promise((resolve) => {
      const req = { method: "GET", url: "/v1/nothing", headers: { authorization: "Bearer " + key } };
      const res = { statusCode: 0, setHeader() {}, end(b) { resolve({ status: this.statusCode, body: JSON.parse(b) }); } };
      c.handler(req, res);
    });
    expect((await ask("new-key-0123456789")).status).to.equal(404); // known key: past the lock, to a route that is not there
    expect((await ask("old-key-0123456789")).status).to.equal(404);
    expect((await ask("wrong-key-012345678")).status).to.equal(401);
    let code = null;
    try {
      createCheckout(Object.assign({}, base, { apiKey: "short" }));
    } catch (e) {
      code = e.code;
    }
    expect(code).to.equal("bad_config");
  });
});
