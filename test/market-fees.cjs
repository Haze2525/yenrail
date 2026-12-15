// The marketplace server's fee rules from environment variables (FEE_* and BUYER_FEE_*), and that the standalone
// server's module loads at all (a syntax error there once passed every other test).
const { expect } = require("chai");
const { ethers } = require("ethers");
const { feeFromEnv } = require("../server/market-standalone.cjs");

const y = (n) => ethers.parseUnits(String(n), 18);
const fee = (env, price) => ethers.formatUnits(feeFromEnv(env, 18)(y(price)), 18);

describe("Marketplace fee rules (FEE_*, BUYER_FEE_*)", () => {
  it("a percent, a fixed amount, and both (1 deal = 500 + 9.6%)", () => {
    expect(fee({ FEE_RATE: "9.6" }, 10000)).to.equal("960.0");
    expect(fee({ FEE_FIXED: "500" }, 10000)).to.equal("500.0");
    expect(fee({ FEE_FIXED: "500", FEE_RATE: "9.6" }, 10000)).to.equal("1460.0");
    expect(fee({ FEE_RATE: "9.6" }, "0.01")).to.equal("0.00096"); // the rate part rounds down, never up
    expect(feeFromEnv({}, 18)).to.equal(undefined);
  });

  it("bands like income tax: each rate on the part of the price inside its band, with no jump at an edge", () => {
    const env = { FEE_TIERS: "0:10,10000:5,100000:3" };
    expect(fee(env, 5000)).to.equal("500.0");
    expect(fee(env, 10000)).to.equal("1000.0");
    expect(fee(env, 10001)).to.equal("1000.05");
    expect(fee(env, 30000)).to.equal("2000.0");
    expect(fee(env, 200000)).to.equal("8500.0"); // 1,000 + 4,500 + 3,000
    expect(fee(Object.assign({ FEE_FIXED: "100" }, env), 10000)).to.equal("1100.0");
  });

  it("a floor and a ceiling", () => {
    const env = { FEE_RATE: "10", FEE_MIN: "300", FEE_MAX: "5000" };
    expect(fee(env, 1000)).to.equal("300.0");
    expect(fee(env, 10000)).to.equal("1000.0");
    expect(fee(env, 100000)).to.equal("5000.0");
    expect(fee({ FEE_MIN: "300" }, 10000)).to.equal("300.0"); // a floor alone is a fixed fee that never drops
  });

  it("the same forms for a buyer fee", () => {
    expect(ethers.formatUnits(feeFromEnv({ BUYER_FEE_FIXED: "100", BUYER_FEE_RATE: "3" }, 18, "BUYER_FEE")(y(10000)), 18)).to.equal("400.0");
    expect(feeFromEnv({ FEE_RATE: "5" }, 18, "BUYER_FEE")).to.equal(undefined);
  });

  it("refuses settings that cannot mean what they say", () => {
    const bad = (env, msg) => expect(() => feeFromEnv(env, 18)).to.throw(msg);
    bad({ FEE_RATE: "150" }, /percent/);
    bad({ FEE_RATE: "5", FEE_TIERS: "0:5" }, /not both/);
    bad({ FEE_TIERS: "100:5" }, /starts from 0/);
    bad({ FEE_TIERS: "0:10,5000:5,5000:3" }, /goes up/);
    bad({ FEE_TIERS: "0-10" }, /from:percent/);
    bad({ FEE_RATE: "5", FEE_MIN: "500", FEE_MAX: "100" }, /above/);
    bad({ FEE_MAX: "100" }, /needs a fee/);
    bad({ FEE_FIXED: "-1" }, /amount/);
  });
});
