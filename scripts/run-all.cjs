// Runs every kind of deal end to end through the SDK. For each deal it prints the trace (when, who acted, who relayed, where the money went),
// checks that the amounts moved as the rules say, and reconciles the books at the end.
//   local chain:      npx hardhat run scripts/run-all.cjs
//   real JPYC (fork): FORK_URL=<Polygon RPC> npx hardhat run scripts/run-all.cjs
//     (runs on a local fork of Polygon's current state: the real JPYC contract code, but nothing is sent to the network)
const fs = require("node:fs");
const path = require("node:path");
const { ethers, network } = require("hardhat");
const { time } = require("@nomicfoundation/hardhat-network-helpers");
const Yenrail = require("../sdk/yenrail.js");

const FORK = !!process.env.FORK_URL;
const JPYC = "0xE7C3D8C9a439feDe00D2600032D5dB0Be71C3c29";
// TOKEN=USDC runs the same scenarios on a fork with the real USDC (Polygon, 6 decimals). Same numbers, in USDC.
const USDC = process.env.TOKEN === "USDC";
// TOKEN=USDT runs on a fork with the real USDT (Ethereum, 6 decimals, transfer returns nothing, no EIP-3009).
//   FORK_CHAIN_ID=1 TOKEN=USDT FORK_URL=<Ethereum RPC> npx hardhat run scripts/run-all.cjs
// It pays through the allowance path. USDT freezes only the sending side, so the receive-side freeze scenarios do not apply.
const USDT = process.env.TOKEN === "USDT";
const USDT_ADDR = "0xdAC17F958D2ee523a2206206994597C13D831ec7";
const USDC_ADDR = "0x3c499c542cEF5E3811e1192ce70d8cC03d5c3359";
const DEC = USDC || USDT ? 6 : 18;
const TOKEN_NAME = USDT ? "USDT" : USDC ? "USDC" : "JPYC";
const NOTE = USDC || USDT ? `**Amounts are in ${TOKEN_NAME} (6 decimals).** Scenarios and numbers are the same as in the JPYC run. ` : "";
// scenarios that do not apply to this token (matched by part of the title)
const SKIP = USDT ? ["Payee frozen by the issuer", "with a frozen payer", "redemption transfer"] : [];
const DAY = 86400;
const yen = (n) => ethers.parseUnits(String(n), DEC);
const fmt = (v) => Number(ethers.formatUnits(v, DEC)).toLocaleString("en-US");
const TOKEN_ABI = [
  "function balanceOf(address) view returns (uint256)", "function transfer(address,uint256) returns (bool)", "function paused() view returns (bool)",
  "function pause()", "function unpause()", "function pauser() view returns (address)", "function blocklister() view returns (address)",
  "function blocklist(address)", "function unBlocklist(address)", "function isBlocklisted(address) view returns (bool)",
  "function transferWithAuthorization(address,address,uint256,uint256,uint256,bytes32,uint8,bytes32,bytes32)",
  "function minterAdmin() view returns (address)", "function configureMinter(address,uint256) returns (bool)", "function mint(address,uint256) returns (bool)",
  "event Transfer(address indexed from, address indexed to, uint256 value)",
  "function owner() view returns (address)", "function issue(uint256)", "function addBlackList(address)", "function removeBlackList(address)", "function approve(address,uint256)",
  "function masterMinter() view returns (address)", "function blacklister() view returns (address)", "function blacklist(address)", "function unBlacklist(address)",
];

async function impersonate(addr) {
  await network.provider.request({ method: "hardhat_impersonateAccount", params: [addr] });
  await network.provider.request({ method: "hardhat_setBalance", params: [addr, "0x56BC75E2D63100000"] });
  return ethers.getSigner(addr);
}

async function main() {
  const [payer, payee, platform, relayer, stranger, payer2, payee2, exchange, issuer] = await ethers.getSigners();
  const names = new Map([[payer.address, "payer"], [payee.address, "payee"], [platform.address, "platform (fee recipient)"], [relayer.address, "relayer"], [stranger.address, "outsider"], [payer2.address, "payer 2"], [payee2.address, "payee 2"], [exchange.address, "issuer's redemption address (stand-in)"]]);
  const who = (a) => names.get(ethers.getAddress(a)) || a.slice(0, 8) + "…";
  const lines = [];
  const log = (s = "") => {
    lines.push(s);
    console.log(s);
  };

  // ── token setup ──
  let token;
  let pause;
  let block;
  if (FORK) {
    token = new ethers.Contract(USDT ? USDT_ADDR : USDC ? USDC_ADDR : JPYC, TOKEN_ABI, ethers.provider);
    const head = await ethers.provider.getBlockNumber();
    // Inside the fork, use the minting authority to mint to the payers through the token's real mint function.
    // (public RPCs refuse log searches, so finding a holder and moving their funds was not an option)
    const admin = await impersonate(USDT ? await token.owner() : USDC ? await token.masterMinter() : await token.minterAdmin());
    if (USDT) {
      // USDT: the owner issues to itself and transfers to the payers; the owner also pauses and blacklists
      await (await token.connect(admin).issue(yen(600000))).wait();
      for (const p of [payer, payer2]) await (await token.connect(admin).transfer(p.address, yen(300000))).wait();
    } else {
    await (await token.connect(admin).configureMinter(admin.address, yen(600000))).wait();
    for (const p of [payer, payer2]) await (await token.connect(admin).mint(p.address, yen(300000))).wait();
    }
    const holder = "minted inside the fork";
    const pauser = USDT ? admin : await impersonate(await token.pauser());
    const blocklister = USDT ? admin : await impersonate(USDC ? await token.blacklister() : await token.blocklister());
    pause = async (on) => (await (on ? token.connect(pauser).pause() : token.connect(pauser).unpause())).wait();
    block = async (a, on) => (await (USDT ? (on ? token.connect(blocklister).addBlackList(a) : token.connect(blocklister).removeBlackList(a)) : USDC ? (on ? token.connect(blocklister).blacklist(a) : token.connect(blocklister).unBlacklist(a)) : on ? token.connect(blocklister).blocklist(a) : token.connect(blocklister).unBlocklist(a))).wait();
    log(`# End-to-end scenarios: fork with the real ${TOKEN_NAME} (${USDT ? "Ethereum" : "Polygon"} at block ${head}, on a local chain)`);
    log(`\n${NOTE}Token: the real ${TOKEN_NAME} contract \`${token.target}\`, code and state as on chain. Test balances were ${holder}. **Nothing was sent to the real network.**`);
  } else {
    token = await (await ethers.getContractFactory("MockToken", issuer)).deploy();
    for (const p of [payer, payer2]) await token.mint(p.address, yen(300000));
    pause = async (on) => (await token.connect(issuer).setPaused(on)).wait(); // the issuer role is played by an account that is not a party
    block = async (a, on) => (await token.connect(issuer).setBlocked(a, on)).wait();
    log("# End-to-end scenarios: local chain (mock token with the same signature scheme as JPYC)");
  }
  const escrow = await (await ethers.getContractFactory("ServiceEscrow", issuer)).deploy(token.target, yen(100000), ethers.ZeroAddress, 0);
  const chainId = Number((await ethers.provider.getNetwork()).chainId);
  log(`\nEscrow contract: \`${escrow.target}\` (cap 100,000 per deal), chain ${chainId}. Amounts are in token units.\n`);

  const relay = async ({ to, data }) => ({ txHash: await network.provider.request({ method: "eth_sendTransaction", params: [{ from: relayer.address, to, data }] }) });
  const fromBlock = await ethers.provider.getBlockNumber(); // events are read from the block the contract was deployed in
  const sdk = (s, over = {}) => Yenrail({ contract: escrow.target, token: token.target, chainId, fromBlock, provider: network.provider, account: s && s.address, relay, pollMs: 5, ...(USDC ? { tokenName: "USD Coin", tokenVersion: "2", decimals: 6 } : {}), ...(USDT ? { payMethod: "allowance", decimals: 6 } : {}), ...over });
  if (USDT) for (const p of [payer, payer2]) await (await token.connect(p).approve(escrow.target, ethers.MaxUint256)).wait(); // one approval each, once (their own gas); after that, signatures only
  const P = sdk(payer), E = sdk(payee), P2 = sdk(payer2), E2 = sdk(payee2), S = sdk(stranger), R = sdk(null);
  const bal = (s) => token.balanceOf(s.address ?? s);
  const input = (over = {}) => ({ orderId: "order-" + Math.random(), payee: payee.address, amount: "10000", fee: "500", feeRecipient: platform.address, deliverInDays: 14, reviewDays: 14, revisionDays: 7, rejects: 2, ...over });
  const pay = async (over = {}, pe = E, pp = P, payerSigner = payer) => pp.checkout(await pe.signOffer({ payer: payerSigner.address, terms: input(over) }));
  const fails = async (p) => {
    try {
      await p;
    } catch (e) {
      return e.code || "error";
    }
    return null;
  };

  const results = [];
  let no = 0;
  /** Run one scenario. fn returns { dealIds, expect: [[who, delta]], held, note } */
  async function scenario(title, fn) {
    if (SKIP.some((k) => title.includes(k))) {
      log(`## (not applicable) ${title}\n\nNot run for this token: ${title.includes("redemption") ? "it has no EIP-3009 transfer" : "its freeze stops only the sending side, not receiving"}.\n`);
      return;
    }
    no++;
    const gas = await Promise.all([payer, payee, payer2, payee2, platform].map((s) => ethers.provider.getBalance(s.address)));
    const before = new Map();
    for (const s of [payer, payee, payer2, payee2, platform, relayer, stranger, exchange]) before.set(s.address, await bal(s));
    const escrowBefore = await bal(escrow.target);
    let ok = true;
    let detail = [];
    let out = {};
    try {
      out = (await fn()) || {};
      for (const [s, delta] of out.expect || []) {
        const got = (await bal(s)) - before.get(s.address);
        if (got !== yen(delta)) {
          ok = false;
          detail.push(`${who(s.address)} changed by ${fmt(got)} (expected ${delta})`);
        }
      }
      for (const s of [relayer, stranger]) if ((await bal(s)) !== before.get(s.address)) (ok = false), detail.push(`${who(s.address)}'s balance moved`);
      if (!out.directGas && !(USDT && out.voids)) {
        const after = await Promise.all([payer, payee, payer2, payee2, platform].map((s) => ethers.provider.getBalance(s.address)));
        if (after.some((v, i) => v !== gas[i])) (ok = false), detail.push("a party paid gas");
      }
      const held = (await bal(escrow.target)) - escrowBefore;
      if (held !== yen(out.held || 0)) (ok = false), detail.push(`the contract's balance changed by ${fmt(held)} (expected ${out.held || 0})`);
    } catch (e) {
      ok = false;
      detail.push("failed midway: " + (e.code || "") + " " + e.message);
    }
    results.push(ok);
    log(`## ${no}. ${title}: ${ok ? "passed" : "**FAILED**"}`);
    if (out.note) log(`\n${out.note}`);
    for (const d of detail) log(`\n- ${d}`);
    for (const id of out.dealIds || []) {
      const t = await R.trace(id);
      log(`\nTrace of deal ${id}:\n`);
      log("| Time | Event | Actor | Sent by | Details |");
      log("|---|---|---|---|---|");
      for (const e of t) {
        if (e.type === "Schedule") continue;
        const at = new Date(e.at * 1000).toISOString().slice(0, 16).replace("T", " ");
        let what = "";
        let body = "";
        let actor = e.actor || e.payer || e.caller;
        if (e.type === "Opened") (what = "funded"), (body = `amount ${Number(e.amount).toLocaleString("en-US")} (fee ${Number(e.fee).toLocaleString("en-US")}), payee ${who(e.payee)}, ${e.bySignatures ? "opened by signatures" : "sent directly"}`);
        else if (e.type === "Acted") (what = { accept: "accepted", cancel: "cancelled", deliver: "delivery declared", release: "released", reject: "rejected", reclaim: "reclaimed", refund: "refunded in full", proposeSplit: "split proposed", acceptSplit: "split accepted", extend: "deadline extended", dispute: "disputed" }[e.act]), (body = e.deliveryHash ? `delivery hash ${e.deliveryHash.slice(0, 18)}…` : e.payeeAmount ? `${Number(e.payeeAmount).toLocaleString("en-US")} to the payee` : e.deliverBy ? `new deadline ${new Date(e.deliverBy * 1000).toISOString().slice(0, 10)}` : "");
        else if (e.type === "Closed") (what = "paid out"), (body = `payee ${Number(e.toPayee).toLocaleString("en-US")}, payer ${Number(e.toPayer).toLocaleString("en-US")}, fee ${Number(e.fee).toLocaleString("en-US")} (${e.reason})`), (actor = null);
        log(`| ${at} | ${what} | ${actor ? who(actor) : "—"} | ${who(e.sender)} | ${body} |`);
      }
    }
    log("");
  }

  const HASH = (s) => Yenrail.hashBytes(new TextEncoder().encode(s));

  await scenario("Happy path: offer, payment, delivery, release", async () => {
    const { dealId } = await pay();
    await E.deliver(dealId, HASH("voice-final.wav"));
    await P.release(dealId);
    return { dealIds: [dealId], expect: [[payer, -10000], [payee, 9500], [platform, 0]], held: 500, note: "The fee of 500 is credited in the contract and pushed to the platform later (see the fee scenario)." };
  });

  await scenario("Payer does nothing: delivery, review period (14 days) passes, the relayer settles", async () => {
    const { dealId } = await pay();
    await E.deliver(dealId, HASH("a.wav"));
    const early = await fails(R.releaseAfterReview(dealId));
    await time.increase(14 * DAY);
    await R.releaseAfterReview(dealId);
    return { dealIds: [dealId], expect: [[payer, -10000], [payee, 9500]], held: 500, note: `Settling before the period ends fails (${early}).` };
  });

  await scenario("Two rejections, third delivery, release", async () => {
    const { dealId } = await pay();
    await E.deliver(dealId, HASH("v1"));
    await P.reject(dealId);
    await E.deliver(dealId, HASH("v2"));
    await P.reject(dealId);
    await E.deliver(dealId, HASH("v3"));
    const third = await fails(P.reject(dealId));
    await P.release(dealId);
    return { dealIds: [dealId], expect: [[payer, -10000], [payee, 9500]], held: 500, note: `A third rejection fails (${third}).` };
  });

  await scenario("Rejections used up, dispute (14 more days), then paid to the payee by time", async () => {
    const { dealId } = await pay({ rejects: 0 });
    await E.deliver(dealId, HASH("v1"));
    await P.dispute(dealId);
    const again = await fails(P.dispute(dealId));
    await time.increase(14 * DAY);
    const early = await fails(R.releaseAfterReview(dealId));
    await time.increase(14 * DAY);
    await R.releaseAfterReview(dealId);
    return { dealIds: [dealId], expect: [[payer, -10000], [payee, 9500]], held: 500, note: `Only one dispute (the second: ${again}). It cannot settle at the original deadline (${early}); it settles after the extended one.` };
  });

  await scenario("No delivery: deadline passes, the payer takes everything back", async () => {
    const { dealId } = await pay();
    const early = await fails(P.reclaim(dealId));
    await time.increase(15 * DAY);
    const late = await fails(E.deliver(dealId, HASH("late")));
    await P.reclaim(dealId);
    return { dealIds: [dealId], expect: [[payer, 0], [payee, 0]], note: `No reclaim before the deadline (${early}). No delivery after the deadline (${late}). The fee is 0.` };
  });

  await scenario("Running late: the payer extends the deadline, delivery, release", async () => {
    const { dealId } = await pay();
    await time.increase(15 * DAY);
    const d = await R.getDeal(dealId);
    await P.extend(dealId, (await R.now()) + 7 * DAY);
    const shorten = await fails(P.extend(dealId, d.deliverBy));
    await E.deliver(dealId, HASH("ok"));
    await P.release(dealId);
    return { dealIds: [dealId], expect: [[payer, -10000], [payee, 9500]], held: 500, note: `The deadline can only move forward (${shorten}).` };
  });

  await scenario("Payee declines (refund in full)", async () => {
    const { dealId } = await pay();
    await E.refund(dealId);
    return { dealIds: [dealId], expect: [[payer, 0], [payee, 0]] };
  });

  await scenario("Settlement: the payer proposes 6,000 to the payee, the payee accepts", async () => {
    const { dealId } = await pay();
    await E.deliver(dealId, HASH("half"));
    await P.proposeSplit(dealId, "6000");
    const self = await fails(P.acceptSplit(dealId, "6000"));
    await E.acceptSplit(dealId, "6000");
    return { dealIds: [dealId], expect: [[payer, -6000], [payee, 5700]], held: 300, note: `The proposer cannot accept their own proposal (${self}). The fee follows the payee's share (500 x 60% = 300).` };
  });

  await scenario("Counter-proposals: payee asks 9,000, payer offers 3,000, payee accepts 3,000", async () => {
    const { dealId } = await pay();
    await E.proposeSplit(dealId, "9000");
    await P.proposeSplit(dealId, "3000");
    const stale = await fails(P.acceptSplit(dealId, "9000"));
    await E.acceptSplit(dealId, "3000");
    return { dealIds: [dealId], expect: [[payer, -3000], [payee, 2850]], held: 150, note: `The overwritten amount can no longer be accepted (${stale}).` };
  });

  await scenario("Reserved payment: sign with no balance, funds arrive later, the relayer submits the payment", async () => {
    const offer = await sdk(payee2).signOffer({ payer: stranger.address, terms: input({ payee: payee2.address }) });
    const r = await S.checkout(offer, { reserve: true });
    const empty = await fails(R.submitPayment(r.payment));
    await (await token.connect(payer2).transfer(stranger.address, yen(10000))).wait(); // stands in for the top-up arriving
    const { dealId } = await R.submitPayment(r.payment);
    await sdk(payee2).deliver(dealId, HASH("x"));
    await S.release(dealId);
    return { dealIds: [dealId], expect: [[payee2, 9500], [payer2, -10000]], held: 500, directGas: true, note: `While the balance is short, submitting fails (${empty}). Once it arrives, the payment goes through without the payer coming back.` };
  });

  await scenario("Reserved payment cancelled: sign, cancel, and funds arriving later are not taken", async () => {
    const offer = await sdk(payee2).signOffer({ payer: stranger.address, terms: input({ payee: payee2.address }) });
    const r = await S.checkout(offer, { reserve: true });
    await S.cancelPayment(r.payment);
    await (await token.connect(payer2).transfer(stranger.address, yen(10000))).wait();
    const blocked = await fails(R.submitPayment(r.payment));
    await (await token.connect(stranger).transfer(payer2.address, yen(10000))).wait();
    return { expect: [[payer2, 0], [payee2, 0]], directGas: true, note: `After cancelling, submitting fails (${blocked}).` };
  });

  await scenario("No relayer (own gas): approve, fund, accept, deliver, release", async () => {
    const dp = sdk(payer, { relay: null });
    const de = sdk(payee, { relay: null });
    const { dealId } = await dp.open(input());
    await de.accept(dealId);
    await de.deliver(dealId, HASH("direct"));
    await dp.release(dealId);
    return { dealIds: [dealId], expect: [[payer, -10000], [payee, 9500]], held: 500, directGas: true, note: "Everything still works with the platform's server down." };
  });

  await scenario("Payer withdraws before the payee accepts (direct path)", async () => {
    const dp = sdk(payer, { relay: null });
    const { dealId } = await dp.open(input());
    const noWork = await fails(sdk(payee, { relay: null }).deliver(dealId, HASH("x")));
    await dp.cancel(dealId);
    return { dealIds: [dealId], expect: [[payer, 0], [payee, 0]], directGas: true, note: `Delivery cannot be declared before accepting (${noWork}).` };
  });

  await scenario("Extra charge: a second deal (3,000) for the same order", async () => {
    const a = await pay({ orderId: "order-777" });
    const b = await pay({ orderId: "order-777/add-1", amount: "3000", fee: "150" });
    await E.deliver(a.dealId, HASH("main"));
    await P.release(a.dealId);
    await E.deliver(b.dealId, HASH("extra"));
    await P.release(b.dealId);
    const v = await R.verify({ dealId: b.dealId, orderId: "order-777/add-1", payee: payee.address, amount: "3000", fee: "150", statuses: ["closed"] });
    return { dealIds: [a.dealId, b.dealId], expect: [[payer, -13000], [payee, 12350]], held: 650, note: `Server-side verify: ${v.ok ? "match" : "mismatch " + v.problems}.` };
  });

  await scenario("Attacks: the relayer alters terms, replays a signature; outsiders and the counterparty try to act. None pass", async () => {
    const offer = await E.signOffer({ payer: payer.address, terms: input() });
    const payment = await P.signPayment(offer);
    const tampered = [];
    tampered.push(await fails(R.submitPayment({ ...payment, terms: { ...payment.terms, payee: stranger.address } }))); // change the payee
    tampered.push(await fails(R.submitPayment({ ...payment, terms: { ...payment.terms, fee: yen(9999) } }))); // raise the fee
    tampered.push(await fails(R.submitPayment({ ...payment, terms: { ...payment.terms, feeRecipient: relayer.address } }))); // redirect the fee
    tampered.push(await fails(R.submitPayment({ ...payment, terms: { ...payment.terms, reviewPeriod: DAY } }))); // shorten the review period
    const { dealId } = await R.submitPayment(payment);
    const replay = await fails(R.submitPayment(payment));
    const others = [await fails(S.release(dealId)), await fails(E.release(dealId)), await fails(S.refund(dealId)), await fails(P.deliver(dealId, HASH("x"))), await fails(S.proposeSplit(dealId, "1"))];
    await E.refund(dealId);
    if ([...tampered, replay, ...others].some((x) => !x)) throw new Error("an operation that must fail went through");
    return { dealIds: [dealId], expect: [[payer, 0], [payee, 0]], note: `Four altered terms (${tampered.join(", ")}), a replay (${replay}), and five actions by outsiders or the counterparty (${others.join(", ")}) were all rejected.` };
  });

  await scenario("Issuer pauses the token: the deal still settles, the payout is recorded, and it is pushed after the pause", async () => {
    const { dealId } = await pay();
    await E.deliver(dealId, HASH("p"));
    await pause(true);
    await P.release(dealId);
    const status = (await R.getDeal(dealId)).status;
    const owed = await R.payoutsOwed(payee.address);
    const early = await fails(S.pushPayout(payee.address));
    await pause(false);
    await S.pushPayout(payee.address);
    return { dealIds: [dealId], expect: [[payer, -10000], [payee, 9500]], held: 500, note: `During the pause the release still goes through and the deal becomes "${status}". The payee's ${Number(owed).toLocaleString("en-US")} is recorded in the contract and cannot be pushed while paused (${early}). After the pause it reached the payee, with an outsider sending the transaction.${FORK ? " (the real " + TOKEN_NAME + " pause authority was exercised inside the fork)" : ""}` };
  });

  await scenario("Payee frozen by the issuer: release goes through, the payee's share is recorded, and it is pushed once unfrozen", async () => {
    const { dealId } = await pay();
    await E.deliver(dealId, HASH("f"));
    await block(payee.address, true);
    await P.release(dealId);
    const owed = await R.payoutsOwed(payee.address);
    const early = await fails(S.pushPayout(payee.address));
    const wrong = await fails(S.pushPayout(stranger.address));
    await block(payee.address, false);
    await S.pushPayout(payee.address);
    return { dealIds: [dealId], expect: [[payer, -10000], [payee, 9500]], held: 500, note: `While frozen the payee cannot be paid (${early}), so ${Number(owed).toLocaleString("en-US")} is recorded. It cannot be pushed to anyone else (${wrong}). After unfreezing it reached the payee.${FORK ? " (the real " + TOKEN_NAME + " freeze authority was exercised inside the fork)" : ""}` };
  });

  await scenario("Split with a frozen payer: the payee is paid at once, only the payer's share is recorded", async () => {
    const { dealId } = await pay();
    await E.proposeSplit(dealId, "6000");
    await block(payer.address, true);
    await P.acceptSplit(dealId, "6000");
    const got = await bal(payee);
    const owed = await R.payoutsOwed(payer.address);
    await block(payer.address, false);
    await S.pushPayout(payer.address);
    return { dealIds: [dealId], expect: [[payer, -6000], [payee, 5700]], held: 300, note: `With the payer frozen, the payee's 5,700 arrived at settlement (one party's freeze does not block the other). The payer's ${Number(owed).toLocaleString("en-US")} was recorded and returned after unfreezing.` };
    void got;
  });

  await scenario("Accrued fees pushed to the platform (anyone can send it; it only goes to the platform)", async () => {
    const owed = await R.feesOwed(platform.address);
    await S.pushFees(platform.address);
    const again = await fails(R.pushFees(platform.address));
    return { expect: [[platform, Number(owed)]], held: -Number(owed), note: `Pushed ${Number(owed).toLocaleString("en-US")}. A second push fails (${again}). An outsider sent the transaction; the platform received the money.` };
  });

  await scenario("Amount edges: 1 unit, exactly the cap (100,000), cap + 1, zero fee", async () => {
    const one = await pay({ amount: "1", fee: "0", feeRecipient: undefined });
    await P.release(one.dealId);
    const max = await pay({ amount: "100000", fee: "5000" });
    await P.release(max.dealId);
    const over = await fails(pay({ amount: "100001", fee: "0" }));
    return { dealIds: [one.dealId, max.dealId], expect: [[payer, -100001], [payee, 95001]], held: 5000, note: `One unit over the cap cannot open (${over}).` };
  });

  await scenario("Payee's redemption transfer relayed (no gas for the payee; the sender on chain is still the payee's wallet)", async () => {
    const d = { name: USDC ? "USD Coin" : "JPY Coin", version: USDC ? "2" : "1", chainId, verifyingContract: token.target };
    const nonce = ethers.hexlify(ethers.randomBytes(32));
    const validBefore = (await time.latest()) + 3600;
    const sig = ethers.Signature.from(await payee.signTypedData(d, { TransferWithAuthorization: [{ name: "from", type: "address" }, { name: "to", type: "address" }, { name: "value", type: "uint256" }, { name: "validAfter", type: "uint256" }, { name: "validBefore", type: "uint256" }, { name: "nonce", type: "bytes32" }] }, { from: payee.address, to: exchange.address, value: yen(3000), validAfter: 0, validBefore, nonce }));
    const receipt = await (await token.connect(relayer).transferWithAuthorization(payee.address, exchange.address, yen(3000), 0, validBefore, nonce, sig.v, sig.r, sig.s)).wait();
    const tr = receipt.logs.map((l) => { try { return token.interface.parseLog(l); } catch (e) { return null; } }).find((e) => e && e.name === "Transfer");
    if (tr.args[0] !== payee.address) throw new Error("the on-chain sender is not the payee's wallet");
    return { expect: [[payee, -3000], [exchange, 3000]], note: `On chain the sender is ${who(tr.args[0])}, the recipient is ${who(tr.args[1])}, amount 3,000. The relayer sent the transaction. Whether an issuer accepts this as a redemption deposit must be confirmed with the issuer.` };
  });

  // ── books ──
  await (await escrow.connect(stranger).pushFees(platform.address)).wait().catch(() => {});
  const rec = await R.reconcile();
  const count = Number(await escrow.dealCount());
  log(`## Books`);
  log(`\n- deals opened ${count}, still open ${rec.openDeals.length}`);
  log(`- contract balance ${rec.balance} = open deals ${rec.openTotal} + fees owed ${rec.feesOwed} + deferred payouts ${rec.payoutsOwed}: ${rec.ok ? "balanced" : "**NOT balanced** (off by " + rec.diff + ")"}`);
  log(`- relayer's token balance ${fmt(await bal(relayer))}, outsider's ${fmt(await bal(stranger))}`);
  const pass = results.filter(Boolean).length;
  log(`\n**Result: ${pass} / ${results.length} scenarios passed; books ${rec.ok ? "balance" : "do NOT balance"}**`);

  const file = path.join(__dirname, "..", "reports", FORK ? (USDT ? "run-fork-usdt.md" : USDC ? "run-fork-usdc.md" : "run-fork.md") : "run-local.md");
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, lines.join("\n") + "\n");
  if (pass !== results.length || !rec.ok || rec.openDeals.length || (await bal(relayer)) !== 0n) process.exitCode = 1;
}

main().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
