#!/usr/bin/env node
// Make the xpub a shop gives its server (createCheckout({ payeeKey })), from the owner's recovery phrase.
// Run it on your own machine. The phrase is read from a file or from standard input, never from the command line
// (a command line is kept in the shell's history).
//
//   node scripts/receiving-key.cjs phrase.txt
//   node scripts/receiving-key.cjs < phrase.txt
const fs = require("node:fs");
const { xpubFromPhrase, receivingWallets, RECEIVING_PATH } = require("../server/receiving.cjs");

const file = process.argv[2];
const phrase = (file ? fs.readFileSync(file, "utf8") : fs.readFileSync(0, "utf8")).trim();
if (phrase.split(/\s+/).length < 12) {
  console.error("Give a recovery phrase of 12 or 24 words, in a file or on standard input.");
  process.exit(1);
}
const xpub = xpubFromPhrase(phrase, process.env.PHRASE_PASSWORD);
const first = receivingWallets(phrase, 3, process.env.PHRASE_PASSWORD).map((w) => w.address);
console.log(`payeeKey (give this to the server; it cannot move funds):\n${xpub}\n`);
console.log(`Branch ${RECEIVING_PATH}. The first addresses it makes:\n  ${first.join("\n  ")}`);
console.log("\nWallet apps do not show this branch. Move the funds with scripts/sweep.cjs (see docs/PRIVACY.md).");
