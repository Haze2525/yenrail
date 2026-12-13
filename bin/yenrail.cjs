#!/usr/bin/env node
// npx yenrail <command>
//   serve            the checkout as a server of its own, set up from .env (server/standalone.cjs)
//   market           the marketplace server (escrow between your users), set up from .env (server/market-standalone.cjs)
//   init             a ready-to-run shop from a template (scripts/init.cjs)
//   receiving-key    your xpub from your recovery phrase, for an address per order (scripts/receiving-key.cjs)
//   sweep            move what the per-order addresses hold to one address (scripts/sweep.cjs)
//   refund           sign and send a refund with the key of the address that was paid (scripts/refund.cjs)
//   redeem           sign the transfer a JPYC EX redemption booking asks for, back to yen (scripts/redeem.cjs)
//   gas-station      top up the gas wallets of shops whose payments pay the fee (server/gas-station-standalone.cjs)
//   check            pay a running checkout server on a test network and check every step (scripts/check.cjs)
//   openapi          print the API description (docs/openapi.json)
"use strict";
const path = require("node:path");
const root = path.join(__dirname, "..");
const commands = {
  serve: "server/standalone.cjs",
  market: "server/market-standalone.cjs",
  init: "scripts/init.cjs",
  "receiving-key": "scripts/receiving-key.cjs",
  sweep: "scripts/sweep.cjs",
  refund: "scripts/refund.cjs",
  redeem: "scripts/redeem.cjs",
  check: "scripts/check.cjs",
  "gas-station": "server/gas-station-standalone.cjs",
};
const [cmd, ...rest] = process.argv.slice(2);
if (cmd === "openapi") {
  process.stdout.write(require("node:fs").readFileSync(path.join(root, "docs", "openapi.json"), "utf8"));
} else if (cmd === "--version" || cmd === "-v") {
  console.log(require(path.join(root, "package.json")).version);
} else if (!commands[cmd]) {
  console.log("Usage: yenrail <serve | market | gas-station | init | receiving-key | sweep | refund | redeem | check | openapi> [options]\n\n  serve          run the checkout server from .env (see .env.example)\n  market         run the marketplace server (escrow between your users) from .env\n  init           make a shop from a template: yenrail init --list\n  receiving-key  print your xpub (an address per order)\n  sweep          gather the per-order addresses into one\n  refund         sign and send a refund\n  redeem         send JPYC to JPYC EX for yen (book it there first)\n  check          pay your running server on a test network and check every step\n  openapi        print docs/openapi.json");
  process.exit(cmd ? 1 : 0);
} else {
  const file = path.join(root, commands[cmd]);
  process.argv = [process.argv[0], file, ...rest];
  if (cmd === "gas-station") {
    require(path.join(root, "server/chain.cjs")).loadEnvFile(path.join(process.cwd(), ".env"));
    const { createGasStationStandalone } = require(file);
    createGasStationStandalone()
      .then(async (s) => {
        const bye = () => s.stop().then(() => process.exit(0), () => process.exit(1));
        process.on("SIGTERM", bye);
        process.on("SIGINT", bye);
        const port = await s.start();
        const st = await s.station.status();
        console.log(JSON.stringify({ t: new Date().toISOString(), msg: "gas station serving", port, address: st.address, chainId: st.chainId, balance: st.balance }));
      })
      .catch((e) => {
        console.error("yenrail gas-station: " + (e.shortMessage || e.message));
        process.exit(1);
      });
  } else if (cmd === "market") {
    require(path.join(root, "server/chain.cjs")).loadEnvFile(path.join(process.cwd(), ".env"));
    const { createMarketStandalone } = require(file);
    Promise.resolve()
      .then(() => require(path.join(root, "server/chain.cjs")).mainnetGuard())
      .then(() => createMarketStandalone())
      .then((s) => {
        const bye = () => s.stop().then(() => process.exit(0), () => process.exit(1));
        process.on("SIGTERM", bye);
        process.on("SIGINT", bye);
        return s.start();
      })
      .catch((e) => {
        console.error(e instanceof require(path.join(root, "server/chain.cjs")).ChainConfigError || e.code === "bad_config" ? "yenrail market: " + e.message : e);
        process.exit(1);
      });
  } else if (cmd === "serve") {
    // standalone.cjs starts only when it is the main module; start it the same way from here
    const { loadEnvFile, ChainConfigError } = require(path.join(root, "server/chain.cjs"));
    const { createStandalone } = require(file);
    loadEnvFile(path.join(process.cwd(), ".env"));
    Promise.resolve()
      .then(() => require(path.join(root, "server/chain.cjs")).mainnetGuard())
      .then(() => createStandalone())
      .then((s) => {
        const bye = () => s.stop().then(() => process.exit(0), () => process.exit(1));
        process.on("SIGTERM", bye);
        process.on("SIGINT", bye);
        return s.start();
      })
      .catch((e) => {
        console.error(e instanceof ChainConfigError || e.code === "bad_config" ? "yenrail: " + e.message : e);
        process.exit(1);
      });
  } else {
    // A script that runs only as the main module (init, refund, redeem, check) exports main(argv): call it here.
    // The others (receiving-key, sweep) run when they are loaded.
    const m = require(file);
    if (m && typeof m.main === "function") {
      Promise.resolve(m.main(rest)).then(
        (r) => process.exit(cmd === "check" && !(r && r.ok) ? 1 : 0),
        (e) => {
          console.error(e && e.message ? e.message : e);
          process.exit(1);
        },
      );
    }
  }
}
