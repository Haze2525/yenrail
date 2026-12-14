// Copy what may be published into a new folder, leaving out the maintainers' own notes and stray files,
// and stop if anything private is left. It publishes nothing and makes no commit: read the folder, then
// decide where it goes.
//
//   node scripts/export-public.cjs <empty folder> [--deny-file <file with one private word per line>]
//
// Only files git tracks are copied (never .env, keys, databases or build output). The words in --deny-file
// (names, e-mail addresses, home paths) are checked case-insensitively in every copied file; keep that file
// outside the repository.
const fs = require("fs");
const path = require("path");
const { execFileSync } = require("child_process");

const ROOT = path.join(__dirname, "..");
// the maintainers' own working notes and stray screenshots: not part of the project
const PRIVATE = [
  /^HANDOFF\.md$/,
  /^SUMMARY\.ja\.md$/,
  /^docs\/PRODUCTION\.ja\.md$/,
  /^docs\/GAS-STATION-VM\.ja\.md$/,
  /^docs\/outreach\//,
  /^[^/]+\.png$/,
  /^[^/]+\.log$/,
  /^reports\/console\//,
  // the basket experiment: a token that targets the yen is a legal question of its own (docs/BASKET-YEN.ja.md 6).
  // It stays in the working repository until that is answered
  /^contracts\/experimental\//,
  /^server\/basket-keeper\.cjs$/,
  /^test\/basket-yen\.cjs$/,
  /^scripts\/sim-basket-yen\.cjs$/,
  /^reports\/basket-yen-sim\.md$/,
  /^docs\/BASKET-YEN\.ja\.md$/,
];
// what the kept files say about the files left out is taken out with them: [file, pattern, replacement]
const STRIP = [
  ["CHANGELOG.md", /^- Experimental: `contracts\/experimental\/BasketYen\.sol`.*\r?\n(\r?\n)?/m, ""],
  ["docs/README.ja.md", /^- 実験: .*BASKET-YEN\.ja\.md.*\r?\n/m, ""],
  ["docs/ANY-COIN.ja.md", /・\[BASKET-YEN\.ja\.md\]\(BASKET-YEN\.ja\.md\) の 6/, ""],
  // the experiment's 11 tests go with it: the count in the README is the published copy's
  ["docs/GUIDE.md", /\| 377 passing \(/, "| 366 passing ("],
];
// nothing that is published may still point at what was left out
const LEFT_OUT = /basket[-_ ]?yen|basket-keeper/i;
// never published, whatever --deny-file says
const ALWAYS = [/BEGIN [A-Z ]*PRIVATE KEY/, /\b(?:sk|rk)_live_[0-9A-Za-z]{10,}/, /[A-Za-z]:[\/]Users[\/]/, /\/home\/[a-z][\w-]*\//, /\/Users\/[A-Za-z][\w-]*\//];

function main(argv) {
  const out = argv[0];
  if (!out) throw new Error("Usage: node scripts/export-public.cjs <empty folder> [--deny-file <file>]");
  const i = argv.indexOf("--deny-file");
  const deny = i > 0 ? fs.readFileSync(argv[i + 1], "utf8").split(/\r?\n/).map((s) => s.trim()).filter(Boolean) : [];
  const dest = path.resolve(out);
  if (dest.startsWith(path.resolve(ROOT) + path.sep) || dest === path.resolve(ROOT)) throw new Error("Write the export outside the repository");
  if (fs.existsSync(dest) && fs.readdirSync(dest).length) throw new Error(dest + " is not empty");

  const files = execFileSync("git", ["ls-files", "-z"], { cwd: ROOT }).toString("utf8").split("\0").filter(Boolean);
  const kept = files.filter((f) => !PRIVATE.some((r) => r.test(f)) && fs.existsSync(path.join(ROOT, f)));
  const problems = [];
  for (const f of kept) {
    let buf = fs.readFileSync(path.join(ROOT, f));
    let text = buf.includes(0) ? null : buf.toString("utf8");
    if (text != null) {
      for (const [file, pattern, to] of STRIP) {
        if (file !== f) continue;
        if (!pattern.test(text)) problems.push(`${f}: the line to take out was not found (${pattern})`);
        text = text.replace(pattern, to);
        buf = Buffer.from(text, "utf8");
      }
      if (f !== "scripts/export-public.cjs" && LEFT_OUT.test(text)) problems.push(`${f}: still mentions the basket experiment, which is left out`);
      // the export script itself names the patterns it looks for
      if (f !== "scripts/export-public.cjs") for (const r of ALWAYS) if (r.test(text)) problems.push(`${f}: matches ${r}`);
      const low = text.toLowerCase();
      for (const w of deny) if (low.includes(w.toLowerCase())) problems.push(`${f}: contains a word from the deny file`);
    }
    fs.mkdirSync(path.dirname(path.join(dest, f)), { recursive: true });
    fs.writeFileSync(path.join(dest, f), buf);
  }
  if (problems.length) {
    fs.rmSync(dest, { recursive: true, force: true });
    throw new Error("Stopped, nothing exported:\n  " + problems.join("\n  "));
  }
  console.log(`exported ${kept.length} of ${files.length} tracked files to ${dest}`);
  console.log(`left out: ${files.length - kept.length} (working notes, stray screenshots)`);
  console.log("No git history was copied. Start a new repository there, read it, and commit under the name you want public.");
}

try {
  main(process.argv.slice(2));
} catch (e) {
  console.error(e.message);
  process.exit(1);
}
