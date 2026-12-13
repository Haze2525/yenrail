// Subscriptions: one mandate signature; each period anyone may collect that period's amount, once, inside its window.
const { expect } = require("chai");
const { ethers } = require("hardhat");
const { time } = require("@nomicfoundation/hardhat-network-helpers");
const { DAY, yen, vrs } = require("./helpers.cjs");

const PLAN = [
  { name: "token", type: "address" }, { name: "payer", type: "address" }, { name: "payee", type: "address" }, { name: "amount", type: "uint256" },
  { name: "feeRecipient", type: "address" }, { name: "fee", type: "uint256" }, { name: "start", type: "uint64" }, { name: "interval", type: "uint32" },
  { name: "grace", type: "uint32" }, { name: "periods", type: "uint32" }, { name: "ref", type: "bytes32" }, { name: "canceller", type: "address" },
];
const MANDATE_TYPES = { Mandate: [{ name: "plan", type: "Plan" }, { name: "deadline", type: "uint256" }], Plan: PLAN };
const CANCEL_TYPES = { Cancel: [{ name: "id", type: "bytes32" }, { name: "deadline", type: "uint256" }] };
const PERMIT_TYPES = { Permit: [{ name: "owner", type: "address" }, { name: "spender", type: "address" }, { name: "value", type: "uint256" }, { name: "nonce", type: "uint256" }, { name: "deadline", type: "uint256" }] };
const NO_PERMIT = { value: 0, deadline: 0, v: 0, r: ethers.ZeroHash, s: ethers.ZeroHash };
const MONTH = 30 * DAY;

describe("Subscriptions (one mandate, one collection per period)", () => {
  let token, subs, buyer, shop, project, anyone, other;
  let chainId;
  const dom = () => ({ name: "Subscriptions", version: "1", chainId, verifyingContract: subs.target });
  const plan = async (over = {}) =>
    Object.assign({ token: token.target, payer: buyer.address, payee: shop.address, amount: yen(980), feeRecipient: project.address, fee: yen(5),
      start: await time.latest(), interval: MONTH, grace: 7 * DAY, periods: 12, ref: ethers.id("sub_1"), canceller: ethers.ZeroAddress }, over);
  const mandate = async (p, { signer = buyer, deadline } = {}) => {
    deadline ??= (await time.latest()) + 3600;
    return { deadline, sig: await signer.signTypedData(dom(), MANDATE_TYPES, { plan: p, deadline }) };
  };
  const permitFor = async (value, signer = buyer) => {
    const deadline = (await time.latest()) + 3600;
    const nonce = await token.nonces(signer.address);
    const sig = await signer.signTypedData({ name: "JPY Coin", version: "1", chainId, verifyingContract: token.target }, PERMIT_TYPES, { owner: signer.address, spender: subs.target, value, nonce, deadline });
    return Object.assign({ value, deadline }, vrs(sig));
  };
  const begin = async (p, opts = {}) => {
    const m = await mandate(p, opts);
    return subs.connect(anyone).begin(p, m.deadline, m.sig, opts.permit ?? (await permitFor(p.amount * BigInt(p.periods))));
  };

  beforeEach(async () => {
    [buyer, shop, project, anyone, other] = await ethers.getSigners();
    chainId = (await ethers.provider.getNetwork()).chainId;
    token = await (await ethers.getContractFactory("MockToken")).deploy();
    subs = await (await ethers.getContractFactory("Subscriptions")).deploy();
    await token.mint(buyer.address, yen(100000));
  });

  it("the mandate and a permit begin it, and the first period is paid at once: shop less the fee, and the fee", async () => {
    const p = await plan();
    const id = await subs.idOf(p);
    await expect(begin(p)).to.emit(subs, "Begun").and.to.emit(subs, "Collected").withArgs(id, 0, yen(980), yen(5));
    expect(await token.balanceOf(shop.address)).to.equal(yen(975));
    expect(await token.balanceOf(project.address)).to.equal(yen(5));
    expect(await token.balanceOf(subs.target)).to.equal(0n);
    const st = await subs.states(id);
    expect(st.collected).to.equal(1n);
    expect(st.next).to.equal(1n);
  });

  it("whoever collects cannot skip the fee by choosing the gas", async () => {
    const p = await plan();
    await begin(p);
    await time.increase(MONTH);
    await token.setGasCost((require("hardhat").__SOLIDITY_COVERAGE_RUNNING ? 400000 : 3000000) /* under coverage every step is traced: a smaller burn keeps it in memory */, project.address);
    const need = await subs.connect(shop).collect.estimateGas(p);
    let reverted = 0;
    let done = false;
    for (let gas = need - 10000n; gas > need - 300000n && !done; gas -= 10000n) {
      try {
        await (await subs.connect(shop).collect(p, { gasLimit: gas })).wait();
        done = true;
      } catch {
        reverted++;
      }
    }
    if (!done) await (await subs.connect(shop).collect(p)).wait();
    expect(reverted).to.be.greaterThan(0);
    expect(await token.balanceOf(project.address)).to.equal(yen(10));
  });

  it("each period is collected once, by anyone, only inside its window", async () => {
    const p = await plan();
    await begin(p);
    await expect(subs.connect(other).collect(p)).to.be.revertedWithCustomError(subs, "NotDue"); // period 0 again
    await time.increase(MONTH);
    await subs.connect(other).collect(p);
    await expect(subs.connect(other).collect(p)).to.be.revertedWithCustomError(subs, "NotDue");
    expect(await token.balanceOf(shop.address)).to.equal(yen(975 * 2));
  });

  it("a period missed past its grace is skipped for good: nothing is charged late, nothing twice", async () => {
    const p = await plan();
    await begin(p);
    await time.increase(MONTH + 8 * DAY); // period 1 is past its grace
    await expect(subs.collect(p)).to.be.revertedWithCustomError(subs, "NotDue");
    await time.increase(MONTH - 8 * DAY); // period 2 opens
    await subs.collect(p);
    expect((await subs.states(await subs.idOf(p))).collected).to.equal(2n);
    expect(await token.balanceOf(buyer.address)).to.equal(yen(100000 - 980 * 2));
  });

  it("stops after the last period", async () => {
    const p = await plan({ periods: 2 });
    await begin(p);
    await time.increase(MONTH);
    await subs.collect(p);
    await time.increase(MONTH);
    await expect(subs.collect(p)).to.be.revertedWithCustomError(subs, "NotDue");
  });

  it("the payer or the payee can cancel, also by signature; nothing is collected after", async () => {
    const p = await plan();
    await begin(p);
    await expect(subs.connect(other).cancel(p)).to.be.revertedWithCustomError(subs, "NotAParty");
    const id = await subs.idOf(p);
    const deadline = (await time.latest()) + 3600;
    const sig = await buyer.signTypedData(dom(), CANCEL_TYPES, { id, deadline });
    await expect(subs.connect(other).cancelBySig(p, shop.address, deadline, sig)).to.be.revertedWithCustomError(subs, "BadSignature");
    await expect(subs.connect(anyone).cancelBySig(p, buyer.address, deadline, sig)).to.emit(subs, "Cancelled").withArgs(id, buyer.address);
    await time.increase(MONTH);
    await expect(subs.collect(p)).to.be.revertedWithCustomError(subs, "IsCancelled");
    const p2 = await plan({ ref: ethers.id("sub_2") });
    await begin(p2);
    await subs.connect(shop).cancel(p2);
    await time.increase(MONTH);
    await expect(subs.collect(p2)).to.be.revertedWithCustomError(subs, "IsCancelled");
  });

  it("the plan's canceller can cancel, and only cancel: it cannot collect anything to itself", async () => {
    const p = await plan({ canceller: other.address });
    await begin(p);
    await expect(subs.connect(anyone).cancel(p)).to.be.revertedWithCustomError(subs, "NotAParty");
    await subs.connect(other).cancel(p);
    expect(await token.balanceOf(other.address)).to.equal(0n);
    await time.increase(MONTH);
    await expect(subs.collect(p)).to.be.revertedWithCustomError(subs, "IsCancelled");
    const m = await mandate(p);
    await expect(subs.connect(other).begin(Object.assign({}, p, { canceller: anyone.address }), m.deadline, m.sig, NO_PERMIT)).to.be.revertedWithCustomError(subs, "BadSignature");
  });

  it("a cancelled plan cannot be begun, and a mandate begins one plan once", async () => {
    const p = await plan();
    await subs.connect(buyer).cancel(p);
    await expect(begin(p)).to.be.revertedWithCustomError(subs, "IsCancelled");
    const q = await plan({ ref: ethers.id("sub_3") });
    const m = await mandate(q);
    const permit = await permitFor(yen(100000));
    await subs.begin(q, m.deadline, m.sig, permit);
    await expect(subs.begin(q, m.deadline, m.sig, NO_PERMIT)).to.be.revertedWithCustomError(subs, "AlreadyBegun");
  });

  it("nobody can change the payee, amount, fee, period or anything else the payer signed", async () => {
    const p = await plan();
    const m = await mandate(p);
    const permit = await permitFor(yen(100000));
    for (const over of [{ payee: other.address }, { amount: yen(9800) }, { fee: yen(500) }, { feeRecipient: other.address }, { interval: DAY }, { grace: MONTH }, { periods: 120 }, { canceller: other.address }, { start: p.start + 1 }, { ref: ethers.id("x") }, { payer: other.address }]) {
      await expect(subs.connect(other).begin(Object.assign({}, p, over), m.deadline, m.sig, permit)).to.be.reverted;
    }
    await expect(subs.begin(p, m.deadline, m.sig, permit)).to.emit(subs, "Collected");
  });

  it("a mandate signed by someone else, or expired, is refused", async () => {
    const p = await plan();
    const forged = await mandate(p, { signer: other });
    await expect(subs.begin(p, forged.deadline, forged.sig, NO_PERMIT)).to.be.revertedWithCustomError(subs, "BadSignature");
    const old = await mandate(p, { deadline: (await time.latest()) - 1 });
    await expect(subs.begin(p, old.deadline, old.sig, NO_PERMIT)).to.be.revertedWithCustomError(subs, "Expired");
  });

  it("an allowance larger than the plan is never used beyond one amount per period", async () => {
    const p = await plan({ periods: 3 });
    await begin(p, { permit: await permitFor(yen(100000)) });
    for (let i = 0; i < 5; i++) await expect(subs.collect(p)).to.be.reverted;
    expect(await token.balanceOf(buyer.address)).to.equal(yen(100000 - 980));
  });

  it("a permit already used (front-run) does not stop the subscription", async () => {
    const p = await plan();
    const permit = await permitFor(yen(100000));
    await token.permit(buyer.address, subs.target, permit.value, permit.deadline, permit.v, permit.r, permit.s);
    await expect(begin(p, { permit })).to.emit(subs, "Collected");
  });

  it("without balance or allowance the collection fails and can be tried again in the window", async () => {
    const p = await plan();
    await begin(p);
    await time.increase(MONTH);
    await token.connect(buyer).transfer(other.address, await token.balanceOf(buyer.address));
    await expect(subs.collect(p)).to.be.reverted;
    await token.connect(other).transfer(buyer.address, yen(1000));
    await subs.collect(p);
    expect((await subs.states(await subs.idOf(p))).collected).to.equal(2n);
  });

  it("a frozen fee recipient does not stop the payment: the shop receives the full amount", async () => {
    const p = await plan();
    await token.setBlocked(project.address, true);
    await expect(begin(p)).to.emit(subs, "Collected").withArgs(await subs.idOf(p), 0, yen(980), 0);
    expect(await token.balanceOf(shop.address)).to.equal(yen(980));
  });

  it("refuses a token that takes a cut on transfer", async () => {
    await token.setBurnBps(100);
    await expect(begin(await plan())).to.be.revertedWithCustomError(subs, "WrongAmountReceived");
  });

  it("refuses broken plans", async () => {
    for (const over of [{ amount: 0n }, { fee: yen(980) }, { interval: 0 }, { periods: 0 }, { grace: 0 }, { grace: MONTH + 1 }, { payee: buyer.address }, { feeRecipient: ethers.ZeroAddress }]) {
      const p = await plan(over);
      const m = await mandate(p);
      await expect(subs.begin(p, m.deadline, m.sig, NO_PERMIT)).to.be.revertedWithCustomError(subs, "BadPlan");
    }
  });

  it("a plan starting later collects nothing at the start, then the first period when it opens", async () => {
    const p = await plan({ start: (await time.latest()) + 10 * DAY });
    await expect(begin(p)).to.not.emit(subs, "Collected");
    await expect(subs.collect(p)).to.be.revertedWithCustomError(subs, "NotDue");
    await time.increase(10 * DAY);
    await expect(subs.collect(p)).to.emit(subs, "Collected").withArgs(await subs.idOf(p), 0, yen(980), yen(5));
  });
});
