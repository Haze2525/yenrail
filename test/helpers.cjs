const { ethers } = require("hardhat");
const { time } = require("@nomicfoundation/hardhat-network-helpers");

const DAY = 86400;
const yen = (n) => ethers.parseUnits(String(n), 18);
const Act = { Accept: 0, Cancel: 1, Deliver: 2, Release: 3, Reject: 4, Reclaim: 5, Refund: 6, ProposeSplit: 7, AcceptSplit: 8, Extend: 9, Dispute: 10 };
const Status = { None: 0n, Offered: 1n, Funded: 2n, Delivered: 3n, Closed: 4n };

const TERMS = [
  { name: "payee", type: "address" }, { name: "amount", type: "uint256" }, { name: "feeRecipient", type: "address" },
  { name: "fee", type: "uint256" }, { name: "deliverWithin", type: "uint32" }, { name: "reviewPeriod", type: "uint32" },
  { name: "revisionPeriod", type: "uint32" }, { name: "rejects", type: "uint8" }, { name: "ref", type: "bytes32" },
];
const OFFER_TYPES = { Offer: [{ name: "payer", type: "address" }, { name: "terms", type: "Terms" }, { name: "offerDeadline", type: "uint256" }], Terms: TERMS };
const ACTION_TYPES = { Action: [{ name: "id", type: "uint256" }, { name: "act", type: "uint8" }, { name: "arg", type: "uint256" }, { name: "actor", type: "address" }, { name: "nonce", type: "uint256" }, { name: "deadline", type: "uint256" }] };
const AUTH = [
  { name: "from", type: "address" }, { name: "to", type: "address" }, { name: "value", type: "uint256" },
  { name: "validAfter", type: "uint256" }, { name: "validBefore", type: "uint256" }, { name: "nonce", type: "bytes32" },
];

const vrs = (sig) => {
  const s = ethers.Signature.from(sig);
  return { v: s.v, r: s.r, s: s.s };
};

async function deploy(maxYen = 1000000, project = {}) {
  const token = await (await ethers.getContractFactory("MockToken")).deploy();
  const escrow = await (await ethers.getContractFactory("ServiceEscrow")).deploy(token.target, yen(maxYen), project.recipient || ethers.ZeroAddress, project.fee || 0);
  return { token, escrow };
}

async function domains(escrow, token) {
  const chainId = (await ethers.provider.getNetwork()).chainId;
  return {
    escrow: { name: "ServiceEscrow", version: "1", chainId, verifyingContract: escrow.target },
    token: { name: "JPY Coin", version: "1", chainId, verifyingContract: token.target },
  };
}

/** Build terms. `over` must give { payee, feeRecipient }. */
function terms(over) {
  return {
    amount: yen(10000), fee: yen(500), deliverWithin: 14 * DAY, reviewPeriod: 7 * DAY, revisionPeriod: 5 * DAY, rejects: 2,
    ref: ethers.id("order-" + Math.random()), ...over,
  };
}

/** Sign the payee's offer and the payer's EIP-3009 authorization (nothing is sent). */
async function signOpen({ escrow, token, payer, payee, t, offerDeadline, validAfter = 0, validBefore }) {
  const d = await domains(escrow, token);
  const now = await time.latest();
  offerDeadline ??= now + 14 * DAY;
  validBefore ??= now + 3 * DAY;
  const offerSig = await payee.signTypedData(d.escrow, OFFER_TYPES, { payer: payer.address, terms: t, offerDeadline }); // the escrow's own signatures are passed as bytes
  const digest = ethers.TypedDataEncoder.hash(d.escrow, OFFER_TYPES, { payer: payer.address, terms: t, offerDeadline });
  const authSig = vrs(
    await payer.signTypedData(d.token, { ReceiveWithAuthorization: AUTH }, { from: payer.address, to: escrow.target, value: t.amount, validAfter, validBefore, nonce: digest }),
  );
  return { payer: payer.address, t, offerDeadline, offerSig, validAfter, validBefore, authSig, digest };
}

/** Submit the signatures and open the deal. `relayer` sends the transaction. */
async function openBySig(ctx, relayer) {
  const o = await signOpen(ctx);
  await ctx.escrow.connect(relayer).openWithSignatures(o.payer, o.t, o.offerDeadline, o.offerSig, o.validAfter, o.validBefore, o.authSig);
  return { id: await ctx.escrow.dealCount(), ...o };
}

/** Signatures for the allowance path (payee's offer + payer's payment). Returns the arguments of openWithAllowance. */
async function signAllowanceOpen({ escrow, token, payer, payee, t }) {
  const d = await domains(escrow, token);
  const now = await time.latest();
  const offer = { payer: payer.address, terms: t, offerDeadline: now + 14 * DAY };
  const offerSig = await payee.signTypedData(d.escrow, OFFER_TYPES, offer);
  const digest = ethers.TypedDataEncoder.hash(d.escrow, OFFER_TYPES, offer);
  const payDeadline = now + 3 * DAY;
  const paySig = await payer.signTypedData(d.escrow, { Payment: [{ name: "offer", type: "bytes32" }, { name: "deadline", type: "uint256" }] }, { offer: digest, deadline: payDeadline });
  return [payer.address, t, offer.offerDeadline, offerSig, payDeadline, paySig];
}

async function signAct({ escrow, token, signer, id, act, arg = 0n, nonce, deadline }) {
  const d = await domains(escrow, token);
  nonce ??= await escrow.nonces(id, signer.address);
  deadline ??= (await time.latest()) + DAY;
  const sig = await signer.signTypedData(d.escrow, ACTION_TYPES, { id, act, arg, actor: signer.address, nonce, deadline });
  return [id, act, arg, signer.address, nonce, deadline, sig];
}

module.exports = { DAY, yen, Act, Status, OFFER_TYPES, ACTION_TYPES, AUTH, vrs, deploy, domains, terms, signOpen, openBySig, signAct, signAllowanceOpen };
