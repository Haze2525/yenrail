// Fails if coverage of the production contracts drops. Run after `npx hardhat coverage` (reads coverage.json).
//   node scripts/check-coverage.cjs
const fs = require("node:fs");

const FLOOR = {
  // contract file -> minimum share covered
  // branches: the constructor's rule for JPYC on Polygon only runs on chain 137 (npm run test:polygon), which a
  // coverage run on the local chain cannot reach: 3 of 244 branches
  "ServiceEscrow.sol": { lines: 1, statements: 1, functions: 1, branches: 0.985 },
  "EscrowFactory.sol": { lines: 1, statements: 1, functions: 1, branches: 1 },
  "PaySplitter.sol": { lines: 1, statements: 1, functions: 1, branches: 1 },
};

const cov = JSON.parse(fs.readFileSync("coverage.json", "utf8"));
let failed = false;
for (const [name, floor] of Object.entries(FLOOR)) {
  const key = Object.keys(cov).find((k) => k.replace(/\\/g, "/").endsWith("contracts/" + name));
  if (!key) {
    console.error(`${name}: not in coverage.json`);
    failed = true;
    continue;
  }
  const f = cov[key];
  const share = (counts) => (counts.length ? counts.filter((n) => n > 0).length / counts.length : 1);
  const got = {
    lines: share(Object.values(f.l)),
    statements: share(Object.values(f.s)),
    functions: share(Object.values(f.f)),
    branches: share(Object.values(f.b).flat()),
  };
  for (const [k, min] of Object.entries(floor)) {
    const ok = got[k] >= min;
    if (!ok) failed = true;
    console.log(`${ok ? "ok  " : "FAIL"} ${name} ${k} ${(got[k] * 100).toFixed(1)}% (floor ${(min * 100).toFixed(0)}%)`);
  }
}
process.exit(failed ? 1 : 0);
