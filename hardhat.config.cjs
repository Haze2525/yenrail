require("@nomicfoundation/hardhat-toolbox");

/**
 * No keys belong in this file.
 * With FORK_URL set, tests and scripts run on a local fork of that chain (real token code, nothing is sent out).
 */
const fork = process.env.FORK_URL;

module.exports = {
  solidity: {
    version: "0.8.28",
    // parts of OpenZeppelin 5 use Cancun opcodes
    settings: { optimizer: { enabled: true, runs: 200 }, evmVersion: "cancun" },
  },
  networks: {
    hardhat: {
      hardfork: "cancun",
      // hardfork history for forked chains
      chains: { 1: { hardforkHistory: { cancun: 0 } }, 137: { hardforkHistory: { cancun: 0 } } },
      ...(fork ? { forking: { url: fork }, chainId: Number(process.env.FORK_CHAIN_ID || 137) } : {}),
      // HARDHAT_CHAIN_ID=137 runs the local chain as Polygon (test/project-fee-polygon.cjs)
      ...(!fork && process.env.HARDHAT_CHAIN_ID ? { chainId: Number(process.env.HARDHAT_CHAIN_ID) } : {}),
      // the shop demo starts its chain a month back, to fill the dashboard with past sales
      ...(process.env.DEMO_START ? { initialDate: process.env.DEMO_START } : {}),
    },
  },
  paths: { sources: "./contracts", tests: "./test" },
  mocha: { timeout: 600000 },
};
