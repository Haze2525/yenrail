// The passkey wallet signs subscription requests only for the Subscriptions contracts it knows, and shows them in full.
const { expect } = require("chai");
const { ethers } = require("hardhat");
const C = require("../wallet/core.js");
const { createSubscriptions } = require("../server/subscriptions.cjs");
const { yen } = require("./helpers.cjs");

describe("Passkey wallet: subscription requests", () => {
  let token, contract, me, gas, shop, other, cfg, subs;
  const asPage = (t) => JSON.parse(JSON.stringify({ domain: t.domain, primaryType: t.primaryType, message: t.message, types: Object.assign({ EIP712Domain: [] }, t.types) }));

  beforeEach(async () => {
    [me, gas, shop, other] = await ethers.getSigners();
    token = await (await ethers.getContractFactory("MockToken")).deploy();
    contract = await (await ethers.getContractFactory("Subscriptions")).deploy();
    await token.mint(me.address, yen(10000));
    cfg = { chainId: 31337, tokens: [{ address: token.target, name: "JPY Coin", version: "1", symbol: "JPYC", decimals: 18 }], splitters: [], subscriptions: [contract.target] };
    subs = createSubscriptions({ contract: contract.target, token: token.target, tokenName: "JPY Coin", tokenVersion: "1", decimals: 18, chainId: 31337, payee: shop.address, provider: ethers.provider, gasWallet: gas });
  });

  it("explains the mandate and the permit, and what it signs begins the subscription on chain", async () => {
    const s = await subs.createPlan({ amount: "980", interval: "month", periods: 6 });
    const p = await subs.prepare({ subscriptionId: s.id, payer: me.address });
    const m = C.describe(asPage(p.mandate), null, cfg, me.address);
    expect(m).to.include({ ok: true, kind: "mandate", periods: 6, interval: 30 * 86400, payee: shop.address });
    expect(m.total).to.equal(yen(980));
    const pm = C.describe(asPage(p.permit), null, cfg, me.address);
    expect(pm).to.include({ ok: true, kind: "permit", spender: contract.target });
    const mandateSig = await me.signTypedData(p.mandate.domain, m.signTypes, p.mandate.message);
    const permitSig = await me.signTypedData(p.permit.domain, pm.signTypes, p.permit.message);
    expect((await subs.begin({ subscriptionId: s.id, mandateSig, permitSig })).status).to.equal("active");
    expect(await token.balanceOf(shop.address)).to.equal(yen(980));
  });

  it("refuses a permit for any other spender, a mandate for an unknown contract, and requests for someone else", async () => {
    const s = await subs.createPlan({ amount: "980", interval: "month" });
    const p = await subs.prepare({ subscriptionId: s.id, payer: me.address });
    const permit = asPage(p.permit);
    permit.message.spender = other.address;
    expect(C.describe(permit, null, cfg, me.address)).to.deep.equal({ ok: false, error: "unknown_contract" });
    const mandate = asPage(p.mandate);
    mandate.domain.verifyingContract = other.address;
    expect(C.describe(mandate, null, cfg, me.address)).to.deep.equal({ ok: false, error: "unknown_contract" });
    expect(C.describe(asPage(p.mandate), null, cfg, other.address)).to.deep.equal({ ok: false, error: "not_me" });
    expect(C.describe(asPage(p.permit), null, cfg, other.address)).to.deep.equal({ ok: false, error: "not_me" });
    const extra = asPage(p.mandate);
    extra.types.Plan = extra.types.Plan.slice(0, -1);
    expect(C.describe(extra, null, cfg, me.address)).to.deep.equal({ ok: false, error: "unsupported" });
    expect(C.describe(asPage(p.mandate), null, Object.assign({}, cfg, { subscriptions: [] }), me.address)).to.deep.equal({ ok: false, error: "unknown_contract" });
  });

  it("explains a cancellation", async () => {
    const s = await subs.createPlan({ amount: "980", interval: "month" });
    const p = await subs.prepare({ subscriptionId: s.id, payer: me.address });
    await subs.begin({ subscriptionId: s.id, mandateSig: await me.signTypedData(p.mandate.domain, p.mandate.types, p.mandate.message), permitSig: await me.signTypedData(p.permit.domain, p.permit.types, p.permit.message) });
    const req = await subs.cancelRequest(s.id);
    expect(C.describe(asPage(req), null, cfg, me.address)).to.include({ ok: true, kind: "cancel" });
  });
});
