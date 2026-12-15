// A shop that prices in yen and takes any coin: CoinPay (the chain's coin and plain tokens), the rate sources, and
// the checkout that quotes an amount per coin and reads the payment back from the chain.
const { expect } = require("chai");
const { ethers } = require("hardhat");
const { time } = require("@nomicfoundation/hardhat-network-helpers");
const http = require("node:http");
const { createCoinCheckout } = require("../server/coin-checkout.cjs");
const { fixedRates, chainlinkRates, agreeingRates, ONE } = require("../server/rates.cjs");
const { xpubFromPhrase, receivingWallets } = require("../server/receiving.cjs");

const coin = (n) => ethers.parseEther(String(n)); // the chain's coin and 18-decimal tokens
const sats = (n) => ethers.parseUnits(String(n), 8);
const REF = ethers.id("order-1");
const codeOf = async (p) => {
  try {
    await p;
  } catch (e) {
    return e.code;
  }
  return null;
};

describe("CoinPay: the chain's coin or any token to a shop, with a reference and a fee", () => {
  let pay, buyer, shop, project, other, token, plain;
  beforeEach(async () => {
    [buyer, shop, project, other] = await ethers.getSigners();
    pay = await (await ethers.getContractFactory("CoinPay")).deploy();
    token = await (await ethers.getContractFactory("MockCoin")).deploy("Wrapped Ether", "WETH", 18);
    plain = await (await ethers.getContractFactory("MockPlainToken")).deploy(); // 6 decimals, with permit
    await token.mint(buyer.address, coin(10));
    await plain.mint(buyer.address, 1000_000000n);
  });

  it("the coin goes on in the same transaction: the shop gets the amount less the fee, and the event carries the reference", async () => {
    const tx = pay.payNative(shop.address, REF, project.address, coin("0.0125"), { value: coin(15) });
    await expect(tx).to.changeEtherBalances([shop, project, pay], [coin("14.9875"), coin("0.0125"), 0n]);
    await expect(tx).to.emit(pay, "Paid").withArgs(REF, buyer.address, shop.address, ethers.ZeroAddress, coin(15), project.address, coin("0.0125"));
    // the same payment again is refused instead of charged again; another amount for the same order is a new payment
    await expect(pay.payNative(shop.address, REF, project.address, coin("0.0125"), { value: coin(15) })).to.be.revertedWithCustomError(pay, "AlreadyPaid");
    await pay.payNative(shop.address, REF, project.address, coin("0.0125"), { value: coin(16) });
    // no fee at all
    await expect(pay.payNative(shop.address, ethers.id("order-2"), ethers.ZeroAddress, 0, { value: coin(1) })).to.changeEtherBalance(shop, coin(1));
    expect(await ethers.provider.getBalance(pay.target)).to.equal(0n);
  });

  it("refuses a payment that could not be right, and a fee that would take it all", async () => {
    const bad = (payee, fee, feeTo, value) => expect(pay.payNative(payee, REF, feeTo, fee, { value })).to.be.revertedWithCustomError(pay, "BadPayment");
    await bad(ethers.ZeroAddress, 0, ethers.ZeroAddress, coin(1));
    await bad(pay.target, 0, ethers.ZeroAddress, coin(1));
    await bad(shop.address, 0, ethers.ZeroAddress, 0);
    await bad(shop.address, coin(1), project.address, coin(1));
    await bad(shop.address, 1, ethers.ZeroAddress, coin(1));
    await expect(pay.payToken(ethers.ZeroAddress, shop.address, 1, REF, ethers.ZeroAddress, 0)).to.be.revertedWithCustomError(pay, "BadPayment");
  });

  it("a fee recipient that refuses the coin does not stop the payment; a shop that refuses it does; nothing re-enters", async () => {
    const refuser = await (await ethers.getContractFactory("MockRefuser")).deploy();
    const tx = pay.payNative(shop.address, REF, refuser.target, coin(1), { value: coin(15) });
    await expect(tx).to.changeEtherBalance(shop, coin(15));
    await expect(tx).to.emit(pay, "Paid").withArgs(REF, buyer.address, shop.address, ethers.ZeroAddress, coin(15), refuser.target, 0);
    await expect(pay.payNative(refuser.target, REF, ethers.ZeroAddress, 0, { value: coin(1) })).to.be.revertedWithCustomError(pay, "TransferFailed");
    const greedy = await (await ethers.getContractFactory("MockGreedyPayee")).deploy(pay.target);
    await expect(pay.payNative(greedy.target, REF, ethers.ZeroAddress, 0, { value: coin(1) })).to.be.revertedWithCustomError(pay, "TransferFailed");
    expect(await ethers.provider.getBalance(greedy.target)).to.equal(0n);
  });

  it("a token: approve, then one call; a token that takes a cut is refused; a frozen fee recipient does not stop it", async () => {
    await token.approve(pay.target, coin(1));
    const tx = pay.payToken(token.target, shop.address, coin(1), REF, project.address, coin("0.01"));
    await expect(tx).to.changeTokenBalances(token, [buyer, shop, project, pay], [-coin(1), coin("0.99"), coin("0.01"), 0n]);
    await expect(tx).to.emit(pay, "Paid").withArgs(REF, buyer.address, shop.address, token.target, coin(1), project.address, coin("0.01"));
    await token.approve(pay.target, coin(1));
    await expect(pay.payToken(token.target, shop.address, coin(1), REF, project.address, coin("0.01"))).to.be.revertedWithCustomError(pay, "AlreadyPaid");
    await token.setCutBps(100);
    await expect(pay.payToken(token.target, shop.address, coin(1), ethers.id("order-2"), ethers.ZeroAddress, 0)).to.be.revertedWithCustomError(pay, "TransferTookACut");
    {
      // the payer cannot skip the fee by choosing the gas
      const jpyc = await (await ethers.getContractFactory("MockToken")).deploy();
      await jpyc.mint(buyer.address, coin(2000));
      await jpyc.approve(pay.target, coin(1200));
      await jpyc.setGasCost((require("hardhat").__SOLIDITY_COVERAGE_RUNNING ? 400000 : 3000000) /* under coverage every step is traced: a smaller burn keeps it in memory */, project.address);
      const args = [jpyc.target, shop.address, coin(1200), ethers.id("order-gas"), project.address, coin(1)];
      const need = await pay.payToken.estimateGas(...args);
      let reverted = 0;
      let done = false;
      for (let gas = need - 10000n; gas > need - 300000n && !done; gas -= 10000n) {
        try {
            await (await pay.payToken(...args, { gasLimit: gas })).wait();
            done = true;
        } catch {
            reverted++;
        }
      }
      if (!done) await (await pay.payToken(...args)).wait();
      expect(reverted).to.be.greaterThan(0);
      expect(await jpyc.balanceOf(project.address)).to.equal(coin(1));
    }
    // the issuer froze the fee recipient: the shop is paid in full
    const jpyc = await (await ethers.getContractFactory("MockToken")).deploy();
    await jpyc.mint(buyer.address, coin(2000));
    await jpyc.setBlocked(project.address, true);
    await jpyc.approve(pay.target, coin(1200));
    await expect(pay.payToken(jpyc.target, shop.address, coin(1200), REF, project.address, coin(1))).to.changeTokenBalances(jpyc, [shop, project], [coin(1200), 0n]);
  });

  it("a token with permit: the approval is signed and used in the same transaction, also when someone used it first", async () => {
    const deadline = (await time.latest()) + 3600;
    const sign = async (value, nonce) => ethers.Signature.from(await buyer.signTypedData({ name: "Plain USD", version: "1", chainId: 31337, verifyingContract: plain.target }, { Permit: [{ name: "owner", type: "address" }, { name: "spender", type: "address" }, { name: "value", type: "uint256" }, { name: "nonce", type: "uint256" }, { name: "deadline", type: "uint256" }] }, { owner: buyer.address, spender: pay.target, value, nonce, deadline }));
    const s = await sign(7_500000n, 0);
    await expect(pay.payTokenWithPermit(plain.target, shop.address, 7_500000n, REF, project.address, 6250n, deadline, s.v, s.r, s.s)).to.changeTokenBalances(plain, [buyer, shop, project], [-7_500000n, 7_493750n, 6250n]);
    const s2 = await sign(1_000000n, 1);
    await plain.connect(other).permit(buyer.address, pay.target, 1_000000n, deadline, s2.v, s2.r, s2.s); // front-run
    await expect(pay.payTokenWithPermit(plain.target, shop.address, 1_000000n, ethers.id("order-2"), ethers.ZeroAddress, 0, deadline, s2.v, s2.r, s2.s)).to.changeTokenBalance(plain, shop, 1_000000n);
  });
});

describe("Rates: what a coin is worth in yen", () => {
  it("fixed rates, feeds read off chain, and several sources that must agree", async () => {
    const fixed = fixedRates({ POL: "80", ETH: "480000" });
    expect(await fixed("POL")).to.equal(80n * ONE);
    expect(await codeOf(fixed("DOGE"))).to.equal("no_rate");
    const Feed = await ethers.getContractFactory("MockFeed");
    const usd = (n) => ethers.parseUnits(String(n), 8);
    const feeds = { ETH: (await Feed.deploy(8, usd(3000))).target, POL: (await Feed.deploy(8, usd("0.5"))).target, JPY: (await Feed.deploy(8, usd("0.00625"))).target };
    const now = () => time.latest();
    const chain = chainlinkRates({ provider: ethers.provider, feeds, now });
    expect(await chain("ETH")).to.equal(480000n * ONE);
    expect(await chain("POL")).to.equal(80n * ONE);
    expect(await codeOf(chain("BTC"))).to.equal("no_rate");
    await time.increase(3700); // the coin's feed is over an hour old; the yen's daily feed is still fine
    expect(await codeOf(chain("ETH"))).to.equal("no_rate");
    expect(() => chainlinkRates({ provider: ethers.provider, feeds: { ETH: feeds.ETH } })).to.throw(/JPY/);
    // the middle of the sources; refused when they are too far apart or too few answer
    const src = (v) => async () => ethers.parseUnits(String(v), 18);
    const down = async () => {
      throw new Error("down");
    };
    expect(await agreeingRates([src(80), src("80.8"), src("79.6")])("POL")).to.equal(80n * ONE); // 1.5% apart
    expect(await codeOf(agreeingRates([src(80), src(81), src(79)])("POL"))).to.equal("no_rate"); // 2.5% apart
    expect(await agreeingRates([src(80), src(81)])("POL")).to.equal(ethers.parseUnits("80.5", 18));
    expect(await codeOf(agreeingRates([src(80), src(90)])("POL"))).to.equal("no_rate");
    expect(await agreeingRates([src(80), src(90)], { maxSpread: 0.2 })("POL")).to.equal(85n * ONE);
    expect(await codeOf(agreeingRates([src(80), down])("POL"))).to.equal("no_rate");
    expect(await agreeingRates([src(80), down, src(80)])("POL")).to.equal(80n * ONE);
  });
});

describe("Coin checkout: priced in yen, paid in any coin", () => {
  let coinPay, splitter, jpyc, weth, wbtc, buyer, shop, gas, project, other;
  let table;
  const make = (extra = {}) =>
    createCoinCheckout(Object.assign({
      provider: ethers.provider, chainId: 31337, payee: shop.address, coinPay: coinPay.target, splitter: splitter.target, gasWallet: gas,
      assets: [
        { symbol: "POL", native: true, decimals: 18 },
        { symbol: "WETH", token: weth.target, decimals: 18, rateAs: "ETH" },
        { symbol: "WBTC", token: wbtc.target, decimals: 8, rateAs: "BTC" },
        { symbol: "JPYC", token: jpyc.target, decimals: 18, yen: true, eip3009: { name: "JPY Coin", version: "1" } },
      ],
      rates: async (s) => {
        if (table[s] == null) throw Object.assign(new Error("no rate"), { code: "no_rate", name: "RateError" });
        return ethers.parseUnits(String(table[s]), 18);
      },
      feeYen: "1", feeRecipient: project.address,
    }, extra));
  const option = (q, symbol) => q.options.find((x) => x.symbol === symbol);

  beforeEach(async () => {
    [buyer, shop, gas, project, other] = await ethers.getSigners();
    coinPay = await (await ethers.getContractFactory("CoinPay")).deploy();
    splitter = await (await ethers.getContractFactory("PaySplitter")).deploy();
    jpyc = await (await ethers.getContractFactory("MockToken")).deploy();
    const Coin = await ethers.getContractFactory("MockCoin");
    weth = await Coin.deploy("Wrapped Ether", "WETH", 18);
    wbtc = await Coin.deploy("Wrapped Bitcoin", "WBTC", 8);
    await jpyc.mint(buyer.address, coin(50000));
    await weth.mint(buyer.address, coin(5));
    await wbtc.mint(buyer.address, sats(1));
    table = { POL: 80, ETH: 480000, BTC: 9600000 };
  });

  it("one invoice in yen, an amount in every coin: rounded up, the fee worth one yen, a cushion if the shop asks", async () => {
    const checkout = make();
    const inv = await checkout.createInvoice({ amount: "1200", orderId: "order-1", memo: "Voice pack" });
    const q = await checkout.quote(inv.id);
    expect(q).to.include({ id: inv.id, status: "open", amountYen: "1200", payee: shop.address, chainId: 31337 });
    expect(q.options.map((x) => [x.symbol, x.how, x.amount, x.fee, x.rate, x.gasless])).to.deep.equal([
      ["POL", "native", "15", "0.0125", "80", false],
      ["WETH", "erc20", "0.0025", "0.000002083333333334", "480000", false],
      ["WBTC", "erc20", "0.000125", "0.00000011", "9600000", false],
      ["JPYC", "eip3009", "1200", "1", "1", true],
    ]);
    expect(option(q, "POL").tx).to.include({ to: coinPay.target });
    expect(BigInt(option(q, "POL").tx.value)).to.equal(coin(15));
    expect(option(q, "JPYC").typedData.message).to.include({ to: splitter.target, value: coin(1200).toString() });
    // 1,000 yen in a coin worth 9,600,000: 0.000104166… is rounded up to the coin's last digit, never down
    const odd = await checkout.quote((await checkout.createInvoice({ amount: "1000" })).id);
    expect(option(odd, "WBTC").amount).to.equal("0.00010417");
    // a 1% cushion on coins that move; a coin that is one yen takes none
    const cushioned = make({ margin: 0.01 });
    const c = await cushioned.quote((await cushioned.createInvoice({ amount: "1200" })).id);
    expect([option(c, "POL").amount, option(c, "JPYC").amount]).to.deep.equal(["15.15", "1200"]);
    // a coin with no rate now is marked, and the others stay
    delete table.BTC;
    const partial = await checkout.quote((await checkout.createInvoice({ amount: "500" })).id);
    expect(option(partial, "WBTC")).to.deep.equal({ symbol: "WBTC", available: false, reason: "no_rate" });
    expect(option(partial, "POL").amount).to.equal("6.25");
    expect(await codeOf(checkout.createInvoice({ amount: "1" }))).to.equal("bad_amount"); // not more than the fee
    expect(await codeOf(checkout.createInvoice({ amount: "abc" }))).to.equal("bad_amount");
    expect(await codeOf(checkout.quote("civ_" + "0".repeat(32)))).to.equal("no_invoice");
  });

  it("paid in the chain's coin: the buyer sends what the page was given, the shop's wallet receives it, the server reads the chain", async () => {
    const seen = [];
    const checkout = make({ onPaid: (inv) => seen.push(inv.id) });
    const inv = await checkout.createInvoice({ amount: "1200", orderId: "order-1" });
    const pol = option(await checkout.quote(inv.id), "POL");
    const tx = await buyer.sendTransaction(pol.tx);
    await expect(tx).to.changeEtherBalances([shop, project], [coin("14.9875"), coin("0.0125")]);
    const paid = await checkout.confirm({ invoiceId: inv.id, txHash: tx.hash });
    expect(paid.status).to.equal("paid");
    expect(paid.paid).to.include({ symbol: "POL", amount: "15", fee: "0.0125", rate: "80", payer: buyer.address, txHash: tx.hash });
    expect(seen).to.deep.equal([inv.id]);
    await checkout.confirm({ invoiceId: inv.id, txHash: tx.hash }); // told again: still one payment
    expect(seen).to.have.length(1);
    const [row] = await checkout.payments();
    expect(row).to.include({ object: "coin_payment", status: "paid", amountYen: "1200", coin: "POL", amount: "15", rate: "80", orderId: "order-1", payer: buyer.address });
    expect((await checkout.quote(inv.id)).status).to.equal("paid");
    // a transaction that is not a payment, and one for another invoice
    const nothing = await buyer.sendTransaction({ to: other.address, value: 1 });
    const inv2 = await checkout.createInvoice({ amount: "1200" });
    await checkout.quote(inv2.id);
    expect(await codeOf(checkout.confirm({ invoiceId: inv2.id, txHash: nothing.hash }))).to.equal("not_paid");
    expect(await codeOf(checkout.confirm({ invoiceId: inv2.id, txHash: tx.hash }))).to.equal("not_paid");
    expect(await codeOf(checkout.confirm({ invoiceId: inv2.id, txHash: "0x12" }))).to.equal("bad_tx");
  });

  it("paid in a token: an approval and a payment; the server finds it on chain even if the buyer closed the page", async () => {
    const checkout = make();
    const inv = await checkout.createInvoice({ amount: "1200" });
    const w = option(await checkout.quote(inv.id), "WBTC");
    await buyer.sendTransaction(w.approve);
    await expect(buyer.sendTransaction(w.tx)).to.changeTokenBalances(wbtc, [buyer, shop, project], [-sats("0.000125"), sats("0.00012489"), sats("0.00000011")]);
    expect((await checkout.get(inv.id)).status).to.equal("open"); // nobody told the server
    await checkout.tick();
    const paid = await checkout.get(inv.id);
    expect(paid.status).to.equal("paid");
    expect(paid.paid).to.include({ symbol: "WBTC", amount: "0.000125", rate: "9600000", payer: buyer.address });
    await checkout.tick(); // a second look changes nothing
    expect((await checkout.payments()).filter((p) => p.status === "paid")).to.have.length(1);
  });

  it("a node that reads logs over 100 blocks at most: the look at the chain reads in pieces and still finds the payment", async () => {
    let refused = 0;
    const limited = Object.create(ethers.provider, {
      getLogs: {
        value: async (f) => {
          if (Number(f.toBlock) - Number(f.fromBlock) + 1 > 100) {
            refused++;
            throw new Error("ranges over 100 blocks are not supported on freetier");
          }
          return ethers.provider.getLogs(f);
        },
      },
    });
    const checkout = make({ provider: limited });
    const inv = await checkout.createInvoice({ amount: "1200" });
    await ethers.provider.send("hardhat_mine", ["0x12c"]); // 300 blocks before the payment
    const w = option(await checkout.quote(inv.id), "WBTC");
    await buyer.sendTransaction(w.approve);
    await buyer.sendTransaction(w.tx);
    await checkout.tick();
    expect(refused).to.be.greaterThan(0);
    expect((await checkout.get(inv.id)).status).to.equal("paid");
  });

  it("paid in JPYC with one signature and no gas, through the same invoice", async () => {
    const checkout = make();
    const inv = await checkout.createInvoice({ amount: "1200" });
    const j = option(await checkout.quote(inv.id), "JPYC");
    const message = Object.assign({}, j.typedData.message, { from: buyer.address });
    const sig = ethers.Signature.from(await buyer.signTypedData(j.typedData.domain, j.typedData.types, message));
    const before = await ethers.provider.getBalance(buyer.address);
    const paid = await checkout.submit({ invoiceId: inv.id, symbol: "JPYC", payer: buyer.address, sig: { v: sig.v, r: sig.r, s: sig.s } });
    expect(paid.status).to.equal("paid");
    expect(paid.paid).to.include({ symbol: "JPYC", amount: "1200", fee: "1", rate: "1", payer: buyer.address });
    expect(await ethers.provider.getBalance(buyer.address)).to.equal(before); // the buyer sent no transaction
    expect(await jpyc.balanceOf(shop.address)).to.equal(coin(1199));
    expect(await jpyc.balanceOf(project.address)).to.equal(coin(1));
    // a signature from someone else, a coin that is not paid by signature, a screened wallet
    const inv2 = await checkout.createInvoice({ amount: "500" });
    const j2 = option(await checkout.quote(inv2.id), "JPYC");
    const forged = ethers.Signature.from(await other.signTypedData(j2.typedData.domain, j2.typedData.types, Object.assign({}, j2.typedData.message, { from: buyer.address })));
    expect(await codeOf(checkout.submit({ invoiceId: inv2.id, symbol: "JPYC", payer: buyer.address, sig: { v: forged.v, r: forged.r, s: forged.s } }))).to.equal("rejected");
    expect(await codeOf(checkout.submit({ invoiceId: inv2.id, symbol: "POL", payer: buyer.address, sig: {} }))).to.equal("bad_request");
    const strict = make({ screen: async (a) => a === buyer.address });
    const inv3 = await strict.createInvoice({ amount: "500" });
    await strict.quote(inv3.id);
    expect(await codeOf(strict.submit({ invoiceId: inv3.id, symbol: "JPYC", payer: buyer.address, sig: {} }))).to.equal("refused");
  });

  it("the rate moves: a quote is held for its minutes, a payment after it must cover the new amount, and a late or short one waits for the shop", async () => {
    const checkout = make();
    const inv = await checkout.createInvoice({ amount: "1200" });
    const first = option(await checkout.quote(inv.id), "POL");
    expect(first.amount).to.equal("15");
    table.POL = 60; // the coin falls a quarter
    expect(option(await checkout.quote(inv.id), "POL").amount).to.equal("15"); // held
    // within the quote (and a short grace after it), the quoted amount pays the invoice
    await time.increase(600 + 60);
    const tx = await buyer.sendTransaction(first.tx);
    expect((await checkout.confirm({ invoiceId: inv.id, txHash: tx.hash })).status).to.equal("paid");

    // later than that: the old amount no longer covers the invoice
    const inv2 = await checkout.createInvoice({ amount: "1200" });
    table.POL = 80;
    const old = option(await checkout.quote(inv2.id), "POL");
    table.POL = 60;
    await time.increase(600 + 121);
    const fresh = option(await checkout.quote(inv2.id), "POL");
    expect(fresh.amount).to.equal("20");
    const late = await buyer.sendTransaction(old.tx);
    expect(await codeOf(checkout.confirm({ invoiceId: inv2.id, txHash: late.hash }))).to.equal("not_paid");
    const waiting = (await checkout.get(inv2.id)).unmatched;
    expect(waiting).to.have.length(1);
    expect(waiting[0]).to.include({ txHash: late.hash, symbol: "POL", amount: "15", payer: buyer.address, reason: "late" });
    // the money did reach the shop: it may take it as payment in full (or send it back)
    expect((await checkout.accept(inv2.id, late.hash)).status).to.equal("paid");
    expect(await codeOf(checkout.accept(inv2.id, ethers.id("x")))).to.equal(null); // already paid: nothing more to do

    // when the coin rises, the old (larger) amount still covers the new quote
    const inv3 = await checkout.createInvoice({ amount: "1200" });
    const high = option(await checkout.quote(inv3.id), "POL"); // 20
    table.POL = 100;
    await time.increase(600 + 121);
    expect(option(await checkout.quote(inv3.id), "POL").amount).to.equal("12");
    const over = await buyer.sendTransaction(high.tx);
    expect((await checkout.confirm({ invoiceId: inv3.id, txHash: over.hash })).paid).to.include({ amount: "20", rate: "100" });

    // short: less than any quote
    const inv4 = await checkout.createInvoice({ amount: "1200" });
    await checkout.quote(inv4.id);
    const c = new ethers.Contract(coinPay.target, ["function payNative(address,bytes32,address,uint256) payable"], buyer);
    const short = await c.payNative(shop.address, ethers.id(inv4.id), ethers.ZeroAddress, 0, { value: coin(11) });
    expect(await codeOf(checkout.confirm({ invoiceId: inv4.id, txHash: short.hash }))).to.equal("not_paid");
    expect((await checkout.get(inv4.id)).unmatched[0]).to.include({ reason: "short", amount: "11" });
  });

  it("with the shop's xpub, every order is paid to an address of its own, in whatever coin", async () => {
    const phrase = "test test test test test test test test test test test junk";
    const checkout = make({ payee: undefined, payeeKey: xpubFromPhrase(phrase) });
    const a = await checkout.createInvoice({ amount: "1200" });
    const b = await checkout.createInvoice({ amount: "800" });
    const [w0, w1] = receivingWallets(phrase, 2);
    expect([a.payee, b.payee]).to.deep.equal([w0.address, w1.address]);
    const tx = await buyer.sendTransaction(option(await checkout.quote(a.id), "POL").tx);
    await checkout.confirm({ invoiceId: a.id, txHash: tx.hash });
    expect(await ethers.provider.getBalance(w0.address)).to.equal(coin("14.9875"));
    // the payment for one order does not pay another
    expect(await codeOf(checkout.confirm({ invoiceId: b.id, txHash: tx.hash }))).to.equal("not_paid");
  });

  it("HTTP: the pay page reads the invoice with its amounts, reports a transaction, and other sites only when allowed; bad settings are refused", async () => {
    const checkout = make({ payOrigins: ["https://shop.example"] });
    const server = http.createServer((req, res) => checkout.handler(req, res));
    await new Promise((ok) => server.listen(0, "127.0.0.1", ok));
    const base = `http://127.0.0.1:${server.address().port}`;
    try {
      const inv = await checkout.createInvoice({ amount: "1200" });
      const r = await fetch(`${base}/invoice/${inv.id}`, { headers: { origin: "https://shop.example" } });
      expect(r.headers.get("access-control-allow-origin")).to.equal("https://shop.example");
      const q = await r.json();
      expect(q.options.map((x) => x.symbol)).to.deep.equal(["POL", "WETH", "WBTC", "JPYC"]);
      expect((await fetch(`${base}/invoice/${inv.id}`, { headers: { origin: "https://evil.example" } })).headers.get("access-control-allow-origin")).to.equal(null);
      const tx = await buyer.sendTransaction(option(q, "POL").tx);
      const done = await (await fetch(`${base}/confirm`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ invoiceId: inv.id, txHash: tx.hash }) })).json();
      expect(done).to.include({ status: "paid" });
      expect(done.paid).to.include({ symbol: "POL", amount: "15" });
      expect((await fetch(`${base}/invoice/civ_nope`)).status).to.equal(404);
      expect((await fetch(`${base}/nothing`)).status).to.equal(404);
    } finally {
      server.close();
    }
    const bad = (over) => {
      try {
        make(over);
      } catch (e) {
        return e.code;
      }
      return null;
    };
    expect(bad({ assets: [] })).to.equal("bad_config");
    expect(bad({ coinPay: undefined })).to.equal("bad_config"); // the chain's coin needs CoinPay
    expect(bad({ rates: undefined })).to.equal("bad_config");
    expect(bad({ feeRecipient: undefined })).to.equal("bad_config");
    expect(bad({ margin: 0.9 })).to.equal("bad_config");
    expect(bad({ assets: [{ symbol: "X", decimals: 18 }] })).to.equal("bad_config");
    expect(bad({ payee: "0x12" })).to.equal("bad_config");
    // only coins worth one yen, paid by signature: no CoinPay and no rates are needed
    const yenOnly = createCoinCheckout({ provider: ethers.provider, chainId: 31337, payee: shop.address, splitter: splitter.target, gasWallet: gas, assets: [{ symbol: "JPYC", token: jpyc.target, decimals: 18, yen: true, eip3009: { name: "JPY Coin", version: "1" } }] });
    expect((await yenOnly.quote((await yenOnly.createInvoice({ amount: "300" })).id)).options[0]).to.include({ symbol: "JPYC", amount: "300", fee: "0", how: "eip3009" });
  });
});
