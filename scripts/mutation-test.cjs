// Injects one bug at a time into the contract and expects the tests to fail (if they pass, the tests have a gap).
//   node scripts/mutation-test.cjs      results are appended to reports/mutation.txt, one line per mutant
const fs = require("node:fs");
const path = require("node:path");
const { spawnSync } = require("node:child_process");

const ROOT = path.join(__dirname, "..");
const FILE = path.join(ROOT, "contracts", "ServiceEscrow.sol");
const OUT = path.join(ROOT, "reports", "mutation.txt");
const HARDHAT = path.join(ROOT, "node_modules", "hardhat", "internal", "cli", "cli.js");
// A backup of the original file makes an interrupted run recoverable (a leftover backup means the last run was cut short: restore from it first).
const BACKUP = FILE + ".orig";
if (fs.existsSync(BACKUP)) fs.copyFileSync(BACKUP, FILE);
else fs.copyFileSync(FILE, BACKUP);
const original = fs.readFileSync(FILE, "utf8");
const FROM = Number(process.env.MUT_FROM || 1);
const TO = Number(process.env.MUT_TO || 999);

const M = [
  ["offer signature not checked", "if (offerUsed[digest]) revert AlreadyUsed();\n        if (!SignatureChecker.isValidSignatureNow(t.payee, digest, offerSig)) revert BadSignature();", "if (offerUsed[digest]) revert AlreadyUsed();"],
  ["out-of-gas payout deferred instead of reverting", "if (gasleft() <= gasBefore / 64) revert BadParams();", ""],
  ["rejections not capped", "t.rejects > MAX_REJECTS", "false"],
  ["no time to redo the work after a rejection", "(t.rejects > 0 && t.revisionPeriod < MIN_REVISION_PERIOD) ||", ""],
  ["project share not capped", "uint256 project = fee < projectFee ? fee : projectFee;", "uint256 project = fee;"],
  ["deal fee below the project fee allowed", "t.fee < projectFee ||", ""],
  ["offer deadline not checked", "if (block.timestamp > offerDeadline) revert Expired();", ""],
  ["offer can be reused","offerUsed[digest] = true;\n\n        id = _create(payer, t, Status.Funded, true);\n        uint256 before = token.balanceOf(address(this));\n        IERC3009","        id = _create(payer, t, Status.Funded, true);\n        uint256 before = token.balanceOf(address(this));\n        IERC3009"],
  ["a directly opened deal starts as funded", "id = _create(msg.sender, t, Status.Offered, false);", "id = _create(msg.sender, t, Status.Funded, false);"],
  ["cap not checked", "t.amount > maxAmount ||", ""],
  ["payee may be the payer", "t.payee == payer ||", ""],
  ["payee may be the contract", "t.payee == address(this) ||", ""],
  ["fee may exceed the amount", "t.fee > t.amount ||", ""],
  ["minimum review period not checked", "t.reviewPeriod < MIN_REVIEW_PERIOD ||", ""],
  ["action nonce not checked", "if (nonce != nonces[id][actor]) revert BadNonce();", ""],
  ["action nonce not advanced", "nonces[id][actor] = nonce + 1;", ""],
  ["action deadline not checked", "if (block.timestamp > deadline) revert Expired();\n        if (nonce != nonces", "if (nonce != nonces"],
  ["anyone can release", "if (!isPayer) revert NotPayer();\n            if (!open_) revert WrongStatus();\n            _payout(id, d, d.amount, \"released\");", "if (!open_) revert WrongStatus();\n            _payout(id, d, d.amount, \"released\");"],
  ["anyone can refund", "if (!isPayee) revert NotPayee();\n            _payout(id, d, 0, \"refunded\");", "_payout(id, d, 0, \"refunded\");"],
  ["payer can cancel after acceptance", "if (st != Status.Offered) revert WrongStatus();\n            _payout(id, d, 0, \"cancelled\");", "_payout(id, d, 0, \"cancelled\");"],
  ["payee can accept after the deadline", "if (block.timestamp > d.deliverBy) revert TooLate();\n            d.status = Status.Funded;", "d.status = Status.Funded;"],
  ["payee can deliver after the deadline", "if (block.timestamp > d.deliverBy) revert TooLate();\n            d.status = Status.Delivered;", "d.status = Status.Delivered;"],
  ["delivery deadline off by one second", "if (block.timestamp > d.deliverBy) revert TooLate();\n            d.status = Status.Delivered;", "if (block.timestamp >= d.deliverBy) revert TooLate();\n            d.status = Status.Delivered;"],
  ["delivery hash not stored", "d.deliveryHash = bytes32(arg);", ""],
  ["payer can reject after the review period", "if (block.timestamp >= reviewEndsAt(id)) revert TooLate();\n            if (d.rejectsLeft == 0) revert NoRejectsLeft();", "if (d.rejectsLeft == 0) revert NoRejectsLeft();"],
  ["rejection deadline off by one second", "if (block.timestamp >= reviewEndsAt(id)) revert TooLate();\n            if (d.rejectsLeft == 0) revert NoRejectsLeft();", "if (block.timestamp > reviewEndsAt(id)) revert TooLate();\n            if (d.rejectsLeft == 0) revert NoRejectsLeft();"],
  ["rejection count not decremented", "d.rejectsLeft -= 1;", ""],
  ["rejection does not extend the deadline", "if (d.deliverBy < floor) d.deliverBy = floor;", ""],
  ["payer can reclaim before the deadline", "if (block.timestamp <= d.deliverBy) revert TooEarly();", ""],
  ["reclaim boundary off by one second", "if (block.timestamp <= d.deliverBy) revert TooEarly();", "if (block.timestamp < d.deliverBy) revert TooEarly();"],
  ["payer can reclaim a delivered deal", "if (st != Status.Funded) revert WrongStatus();\n            if (block.timestamp <= d.deliverBy) revert TooEarly();", "if (block.timestamp <= d.deliverBy) revert TooEarly();"],
  ["split may exceed the amount", "if (arg > d.amount) revert BadParams();", ""],
  ["proposer can accept their own split", "d.splitProposer == actor || ", ""],
  ["split accepted with a different amount", " || d.splitPayeeAmount != arg) {", ") {"],
  ["deadline can be shortened", "if (arg <= d.deliverBy || arg > block.timestamp + MAX_DELIVERY_WINDOW) revert BadParams();", "if (arg > block.timestamp + MAX_DELIVERY_WINDOW) revert BadParams();"],
  ["deadline can be extended without limit", "if (arg <= d.deliverBy || arg > block.timestamp + MAX_DELIVERY_WINDOW) revert BadParams();", "if (arg <= d.deliverBy) revert BadParams();"],
  ["dispute can be raised repeatedly", "if (d.rejectsLeft != 0 || d.disputed) revert DisputeUnavailable();", "if (d.rejectsLeft != 0) revert DisputeUnavailable();"],
  ["dispute allowed while rejections remain", "if (d.rejectsLeft != 0 || d.disputed) revert DisputeUnavailable();", "if (d.disputed) revert DisputeUnavailable();"],
  ["dispute does not extend the review period", "return d.deliveredAt + d.reviewPeriod + (d.disputed ? DISPUTE_EXTENSION : 0);", "return d.deliveredAt + d.reviewPeriod;"],
  ["release allowed before the review period ends", "if (block.timestamp < reviewEndsAt(id)) revert TooEarly();", ""],
  ["timed release boundary off by one second", "if (block.timestamp < reviewEndsAt(id)) revert TooEarly();", "if (block.timestamp <= reviewEndsAt(id)) revert TooEarly();"],
  ["timed release allowed without delivery", "if (d.status != Status.Delivered) revert WrongStatus();\n        if (block.timestamp < reviewEndsAt(id)) revert TooEarly();", "if (block.timestamp < reviewEndsAt(id)) revert TooEarly();"],
  ["fees sent to the caller","token.safeTransfer(recipient, owed);\n        emit FeesPushed","token.safeTransfer(msg.sender, owed);\n        emit FeesPushed"],
  ["fee ledger not cleared", "feesOwed[recipient] = 0;", ""],
  ["fee not proportional on a split", "uint256 fee = payeeGross == amount ? d.fee : (d.fee * payeeGross) / amount;", "uint256 fee = payeeGross == 0 ? 0 : d.fee;"],
  ["fee not credited", "if (fee > project) feesOwed[d.feeRecipient] += fee - project;", ""],
  ["project fee not credited", "if (projectFee > 0) feesOwed[projectRecipient] += projectFee;", ""],
  ["project fee returned with a refund", "uint256 toPayer = amount - payeeGross - shortfall;", "uint256 toPayer = amount - payeeGross;"],
  ["project fee taken twice from a refund", "uint256 shortfall = projectFee - project;", "uint256 shortfall = projectFee;"],
  ["payer's share sent to the payee", "_send(id, d.payer, toPayer);", "_send(id, d.payee, toPayer);"],
  ["deal not marked closed", "d.status = Status.Closed;", ""],
  ["fee-on-transfer token accepted (direct path)", "token.safeTransferFrom(msg.sender, address(this), t.amount);\n        if (token.balanceOf(address(this)) - before != t.amount) revert UnsupportedToken();", "token.safeTransferFrom(msg.sender, address(this), t.amount);"],
  ["allowance path: payment signature not checked","if (!SignatureChecker.isValidSignatureNow(payer, paymentDigest(digest, payDeadline), paySig)) revert BadSignature();",""],
  ["allowance path: deadlines not checked","if (block.timestamp > offerDeadline || block.timestamp > payDeadline) revert Expired();",""],
  ["allowance path: payment deadline not checked","if (block.timestamp > offerDeadline || block.timestamp > payDeadline) revert Expired();","if (block.timestamp > offerDeadline + 0) revert Expired();"],
  ["allowance path: offer deadline not checked","if (block.timestamp > offerDeadline || block.timestamp > payDeadline) revert Expired();","if (block.timestamp > payDeadline) revert Expired();"],
  ["allowance path: deadline off by one second","block.timestamp > offerDeadline || block.timestamp > payDeadline","block.timestamp > offerDeadline || block.timestamp >= payDeadline"],
  ["allowance path: voided signature accepted","if (offerUsed[digest] || paymentVoided[payer][digest]) revert AlreadyUsed();","if (offerUsed[digest]) revert AlreadyUsed();"],
  ["allowance path: offer can be reused","if (offerUsed[digest] || paymentVoided[payer][digest]) revert AlreadyUsed();","if (paymentVoided[payer][digest]) revert AlreadyUsed();"],
  ["allowance path: offer signature not checked","paymentVoided[payer][digest]) revert AlreadyUsed();\n        if (!SignatureChecker.isValidSignatureNow(t.payee, digest, offerSig)) revert BadSignature();\n        if (!SignatureChecker.isValidSignatureNow(payer","paymentVoided[payer][digest]) revert AlreadyUsed();\n        if (!SignatureChecker.isValidSignatureNow(payer"],
  ["allowance path: fee-on-transfer token accepted","token.safeTransferFrom(payer, address(this), t.amount);\n        if (token.balanceOf(address(this)) - before != t.amount) revert UnsupportedToken();","token.safeTransferFrom(payer, address(this), t.amount);"],
  ["allowance path: deal starts as offered","id = _create(payer, t, Status.Funded, true);\n        uint256 before = token.balanceOf(address(this));\n        // Pulled from","id = _create(payer, t, Status.Offered, true);\n        uint256 before = token.balanceOf(address(this));\n        // Pulled from"],
  ["voidPayment recorded for the wrong account","paymentVoided[msg.sender][offer] = true;","paymentVoided[address(0)][offer] = true;"],
  ["payment signature not bound to the offer","keccak256(abi.encode(PAYMENT_TYPEHASH, offer, deadline))","keccak256(abi.encode(PAYMENT_TYPEHASH, bytes32(0), deadline))"],
  ["refused payout not recorded","payoutsOwed[to] += amount;",""],
  ["refused payout recorded for the wrong account","payoutsOwed[to] += amount;","payoutsOwed[msg.sender] += amount;"],
  ["successful payout also recorded (double pay)","(ret.length >= 32 && abi.decode(ret, (bool))))) return;","(ret.length >= 32 && abi.decode(ret, (bool))))) {}"],
  ["deferred payout not cleared when pushed","payoutsOwed[recipient] = 0;",""],
  ["deferred payout sent to the caller","token.safeTransfer(recipient, owed);\n        emit PayoutPushed","token.safeTransfer(msg.sender, owed);\n        emit PayoutPushed"],
  ["a refused payout reverts everything (one freeze blocks the other party)","payoutsOwed[to] += amount;\n        emit PayoutDeferred(id, to, amount);","revert UnsupportedToken();"],
  ["signed action: signature not checked","if (!SignatureChecker.isValidSignatureNow(actor, actionDigest(id, act, arg, actor, nonce, deadline), sig)) {\n            revert BadSignature();\n        }",""],
  ["signed action: signature not bound to the actor","keccak256(abi.encode(ACTION_TYPEHASH, id, uint8(act), arg, actor, nonce, deadline))","keccak256(abi.encode(ACTION_TYPEHASH, id, uint8(act), arg, address(0), nonce, deadline))"],
];

if (FROM === 1) fs.writeFileSync(OUT, `Mutation testing: is every injected bug caught? (${new Date().toISOString()})\n`);
let survived = 0;
try {
  M.forEach(([name, from, to], i) => {
    if (i + 1 < FROM || i + 1 > TO) return;
    if (original.split(from).length !== 2) {
      fs.appendFileSync(OUT, `${i + 1}\tTARGET NOT FOUND\t${name}\n`);
      survived++;
      return;
    }
    fs.writeFileSync(FILE, original.replace(from, to));
    const r = spawnSync(process.execPath, [HARDHAT, "test"], { cwd: ROOT, env: { ...process.env, FUZZ_RUNS: "3", FUZZ_STEPS: "60" }, encoding: "utf8" });
    const out = (r.stdout || "") + (r.stderr || "");
    const failing = (out.match(/(\d+) failing/) || [])[1];
    const compileError = /HH600|Compilation failed/.test(out);
    const caught = r.status !== 0 && !compileError;
    if (!caught) survived++;
    fs.appendFileSync(OUT, `${i + 1}\t${compileError ? "DOES NOT COMPILE" : caught ? `caught (${failing} failing)` : "MISSED"}\t${name}\n`);
  });
} finally {
  fs.writeFileSync(FILE, original);
  fs.unlinkSync(BACKUP);
}
if (TO >= M.length) fs.appendFileSync(OUT, "end " + M.length + String.fromCharCode(10));
process.exit(survived ? 1 : 0);
