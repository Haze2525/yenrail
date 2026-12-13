// What one unit of a coin is worth in yen, for a shop that prices in yen and takes any coin (server/coin-checkout.cjs).
//
// A rate source is an async function (symbol) => yen per unit, as a BigInt scaled by 1e18 ("4800000" yen for one coin
// is 4800000n * 10n ** 18n). The price is the shop's own decision: use any source you trust, and more than one.
//
//   const rates = agreeingRates([chainlinkRates({ provider, feeds: POLYGON_FEEDS }), myExchangeRates], { maxSpread: 0.02 });
//
// Nothing here is on chain when a buyer pays: the shop quotes an amount, the buyer pays that amount, and the shop
// checks the amount it received. A wrong rate makes a wrong quote, so a quote is refused when its sources are old or
// disagree.
"use strict";
const { ethers } = require("ethers");

const ONE = 10n ** 18n;

class RateError extends Error {
  constructor(message) {
    super(message);
    this.name = "RateError";
    this.code = "no_rate";
    this.status = 503;
  }
}

/** Fixed rates, for tests and for coins worth a set number of yen: fixedRates({ POL: "80", ETH: "480000" }). */
function fixedRates(map) {
  const table = new Map(Object.entries(map).map(([k, v]) => [k, ethers.parseUnits(String(v), 18)]));
  return async (symbol) => {
    if (!table.has(symbol)) throw new RateError(`No rate for ${symbol}`);
    return table.get(symbol);
  };
}

const FEED_ABI = ["function decimals() view returns (uint8)", "function latestRoundData() view returns (uint80,int256,uint256,uint256,uint80)"];

/**
 * Rates read from Chainlink-style feeds (each coin in dollars, and the yen in dollars), off chain, with any provider.
 * @param {object} o
 * @param {import('ethers').Provider} o.provider a provider of the chain the feeds are on (it need not be the chain you sell on)
 * @param {Record<string,string>} o.feeds symbol -> feed address; the key JPY is the yen's feed (dollars per yen)
 * @param {number} [o.maxAgeSeconds] a coin's answer older than this is refused (default 3600)
 * @param {number} [o.yenMaxAgeSeconds] the yen's answer older than this is refused (default 93600: the feed updates daily)
 * @param {() => number} [o.now] seconds; default the wall clock
 */
function chainlinkRates(o) {
  if (!o || !o.provider || !o.feeds || !o.feeds.JPY) throw new RateError("chainlinkRates needs a provider and feeds with JPY");
  const now = o.now || (() => Math.floor(Date.now() / 1000));
  const decimals = new Map();
  const read = async (symbol, maxAge) => {
    const address = o.feeds[symbol];
    if (!address) throw new RateError(`No feed for ${symbol}`);
    const feed = new ethers.Contract(address, FEED_ABI, o.provider);
    if (!decimals.has(symbol)) decimals.set(symbol, Number(await feed.decimals()));
    const r = await feed.latestRoundData();
    const age = (await now()) - Number(r[3]);
    if (r[1] <= 0n || age > maxAge || age < -300) throw new RateError(`The ${symbol} feed is old or empty (${age} s)`);
    return { answer: r[1], unit: 10n ** BigInt(decimals.get(symbol)) };
  };
  return async (symbol) => {
    const [coin, yen] = await Promise.all([read(symbol, o.maxAgeSeconds ?? 3600), read("JPY", o.yenMaxAgeSeconds ?? 93600)]);
    // (dollars per coin) / (dollars per yen) = yen per coin
    return (coin.answer * yen.unit * ONE) / (coin.unit * yen.answer);
  };
}

/**
 * Several sources as one: the middle value, refused when they are further apart than maxSpread (0.02 = 2%) or when
 * fewer than `min` of them answer. One source that is wrong, late or tampered with then stops quotes instead of
 * mispricing them.
 */
function agreeingRates(sources, opts = {}) {
  const maxSpread = opts.maxSpread ?? 0.02;
  const min = opts.min ?? Math.min(2, sources.length);
  return async (symbol) => {
    const got = (await Promise.all(sources.map((s) => s(symbol).catch(() => null)))).filter((x) => x != null && x > 0n).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    if (got.length < min) throw new RateError(`Only ${got.length} of ${sources.length} rate sources answered for ${symbol}`);
    const low = got[0];
    const high = got[got.length - 1];
    const mid = got.length % 2 ? got[(got.length - 1) / 2] : (got[got.length / 2 - 1] + got[got.length / 2]) / 2n;
    if ((high - low) * 1000000n > mid * BigInt(Math.round(maxSpread * 1000000))) throw new RateError(`The rate sources disagree on ${symbol} by more than ${(maxSpread * 100).toFixed(1)}%`);
    return mid;
  };
}

/**
 * Chainlink feeds on Polygon. Each was asked for its own description() on 2026-12-12 (read only); check them again
 * before you rely on them, and prefer agreeingRates with a second source. POL uses the feed that describes itself as
 * "MATIC / USD".
 */
const POLYGON_FEEDS = {
  POL: "0xAB594600376Ec9fD91F8e885dADF0CE036862dE0", // "MATIC / USD"
  ETH: "0xF9680D99D6C9589e2a93a78A04A279e509205945", // "ETH / USD"
  BTC: "0xc907E116054Ad103354f2D350FD2514433D57F6f", // "BTC / USD"
  USDC: "0xfE4A8cc5b5B2366C1B58Bea3858e81843581b2F7", // "USDC / USD"
  JPY: "0xD647a6fC9BC6402301583C91decC5989d8Bc382D", // "JPY / USD"
};

module.exports = { fixedRates, chainlinkRates, agreeingRates, POLYGON_FEEDS, RateError, ONE };
