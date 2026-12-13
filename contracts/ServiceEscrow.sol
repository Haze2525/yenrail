// SPDX-License-Identifier: Apache-2.0
pragma solidity 0.8.28;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import {EIP712} from "@openzeppelin/contracts/utils/cryptography/EIP712.sol";
import {SignatureChecker} from "@openzeppelin/contracts/utils/cryptography/SignatureChecker.sol";

/// @dev The receiving form of EIP-3009. Only the recipient (`to`) can submit it, so it cannot be front-run.
interface IERC3009 {
    function receiveWithAuthorization(
        address from,
        address to,
        uint256 value,
        uint256 validAfter,
        uint256 validBefore,
        bytes32 nonce,
        uint8 v,
        bytes32 r,
        bytes32 s
    ) external;
}

/// @title ServiceEscrow: non-custodial escrow for paying for work
/// @notice The payer funds a deal, the payee agrees and delivers, and the money goes to the payee when the payer
///         confirms or the review period runs out. There is no owner, upgrade, pause, or arbiter. Funds only
///         ever move to that deal's payer, payee, fee recipient, or the project's fee recipient fixed at deployment. Each party can act by sending a transaction
///         or by signing a message that anyone may relay; a relayer cannot change what was signed.
/// @dev Unaudited. See docs/THREAT_MODEL.md.
contract ServiceEscrow is ReentrancyGuard, EIP712 {
    using SafeERC20 for IERC20;

    enum Status {
        None,
        Offered, // funded, waiting for the payee to agree (the payer may cancel)
        Funded, // the payee agreed to the terms, waiting for delivery
        Delivered, // delivered, under review
        Closed // paid out
    }

    /// @notice Actions a party can take. The numbering is part of signed messages: never reorder.
    enum Act {
        Accept, // payee: agree to the terms
        Cancel, // payer: withdraw before the payee agrees
        Deliver, // payee: declare delivery (arg = hash of what was delivered)
        Release, // payer: confirm and pay
        Reject, // payer: send back for revision
        Reclaim, // payer: take the money back after a missed delivery deadline
        Refund, // payee: refund in full
        ProposeSplit, // either party: propose a split (arg = the payee's gross share)
        AcceptSplit, // either party: accept the other party's proposal (arg = the same amount)
        Extend, // payer: extend the delivery deadline (arg = the new deadline)
        Dispute // payer: dispute, once, which extends the review period
    }

    /// @notice The terms of a deal. The payee's offer signature covers all of them.
    struct Terms {
        address payee;
        uint256 amount; // amount escrowed, fee included
        address feeRecipient;
        uint256 fee; // credited to feeRecipient on release (part of amount)
        uint32 deliverWithin; // seconds from opening to the delivery deadline
        uint32 reviewPeriod; // seconds from delivery until anyone may release to the payee
        uint32 revisionPeriod; // minimum seconds the payee gets for a revision after a rejection
        uint8 rejects; // number of rejections the payer may use
        bytes32 ref; // hash of the integrator's order id, for matching only; never used to move funds
    }

    struct Sig {
        uint8 v;
        bytes32 r;
        bytes32 s;
    }

    struct Deal {
        address payer;
        address payee;
        address feeRecipient;
        uint256 amount;
        uint256 fee;
        uint64 deliverBy;
        uint64 deliveredAt;
        uint32 reviewPeriod;
        uint32 revisionPeriod;
        uint8 rejectsLeft;
        Status status;
        bool disputed;
        address splitProposer;
        uint256 splitPayeeAmount;
        bytes32 ref;
        bytes32 deliveryHash;
    }

    uint32 public constant MIN_REVIEW_PERIOD = 1 days;
    uint32 public constant MAX_REVIEW_PERIOD = 30 days;
    uint32 public constant MAX_REVISION_PERIOD = 60 days;
    /// @notice Least time the payee gets to redeliver when the deal allows rejections. Without it a payer could
    ///         reject after the delivery deadline and reclaim in the next block, before the payee can redeliver.
    uint32 public constant MIN_REVISION_PERIOD = 1 days;
    uint32 public constant MAX_DELIVERY_WINDOW = 365 days;
    uint32 public constant DISPUTE_EXTENSION = 14 days;
    /// @notice Most rejections a deal may allow. Each one can give the payee a new revision period, so this bounds
    ///         how long a payer can keep the payee working (the payee can always refund to leave).
    uint8 public constant MAX_REJECTS = 10;

    bytes32 private constant TERMS_TYPEHASH = keccak256(
        "Terms(address payee,uint256 amount,address feeRecipient,uint256 fee,uint32 deliverWithin,uint32 reviewPeriod,uint32 revisionPeriod,uint8 rejects,bytes32 ref)"
    );
    bytes32 private constant OFFER_TYPEHASH = keccak256(
        "Offer(address payer,Terms terms,uint256 offerDeadline)Terms(address payee,uint256 amount,address feeRecipient,uint256 fee,uint32 deliverWithin,uint32 reviewPeriod,uint32 revisionPeriod,uint8 rejects,bytes32 ref)"
    );
    bytes32 private constant ACTION_TYPEHASH =
        keccak256("Action(uint256 id,uint8 act,uint256 arg,address actor,uint256 nonce,uint256 deadline)");

    bytes32 private constant PAYMENT_TYPEHASH = keccak256("Payment(bytes32 offer,uint256 deadline)");

    /// @notice The token this escrow holds. Fixed at deployment.
    IERC20 public immutable token;
    /// @notice Largest single deal. Fixed at deployment; to raise it, deploy another escrow.
    uint256 public immutable maxAmount;
    /// @notice The project's fee on each deal, and where it goes. Fixed at deployment (no owner can change it).
    ///         It is owed on every deal that was funded, however the deal closes: like a card processor's fee, it
    ///         is not returned with a refund. It is carved out of the deal's own fee, so every deal's fee must be at
    ///         least this much and what the payee signs and receives is unchanged; the part the payee's share of
    ///         the fee does not cover (a refund, a split) comes out of what returns to the payer.
    address public immutable projectRecipient;
    uint256 public immutable projectFee;

    uint256 public dealCount;
    mapping(uint256 => Deal) private deals;
    /// @notice Nonce for signed actions, per deal and per actor, so one party cannot invalidate the other's signatures.
    mapping(uint256 => mapping(address => uint256)) public nonces;
    /// @notice Offer digests already used to open a deal. An offer opens one deal only.
    mapping(bytes32 => bool) public offerUsed;
    /// @notice Payment signatures voided by the payer (payer => offer digest). Only the payer can void their own.
    mapping(address => mapping(bytes32 => bool)) public paymentVoided;
    /// @notice Fees waiting to be pushed (recipient => amount).
    mapping(address => uint256) public feesOwed;
    /// @notice Payouts the token refused, for example a frozen recipient or a paused token (recipient => amount).
    ///         Anyone can push them to their owner later.
    mapping(address => uint256) public payoutsOwed;

    event Opened(
        uint256 indexed id,
        bytes32 indexed ref,
        address indexed payer,
        address payee,
        uint256 amount,
        address feeRecipient,
        uint256 fee,
        bool bySignatures
    );
    /// @notice Deadlines were set or moved (open, delivery, rejection, extension, dispute).
    event Schedule(uint256 indexed id, uint64 deliverBy, uint64 reviewEndsAt, uint8 rejectsLeft);
    /// @notice A party acted. `actor` is the party; the relayer, if any, is the transaction sender.
    event Acted(uint256 indexed id, Act indexed act, address indexed actor, uint256 arg);
    event Closed(uint256 indexed id, uint256 toPayee, uint256 toPayer, uint256 fee, bytes32 reason, address caller);
    event PaymentVoided(address indexed payer, bytes32 indexed offer);
    event FeesPushed(address indexed recipient, uint256 amount, address caller);
    /// @notice A payout was refused by the token and recorded instead. The deal still closes and the other party is not held up.
    event PayoutDeferred(uint256 indexed id, address indexed recipient, uint256 amount);
    event PayoutPushed(address indexed recipient, uint256 amount, address caller);

    error BadParams();
    error NotPayer();
    error NotPayee();
    error NotParty();
    error WrongStatus();
    error TooEarly();
    error TooLate();
    error NoRejectsLeft();
    error NoMatchingProposal();
    error UnsupportedToken();
    error NothingToPush();
    error Expired();
    error BadSignature();
    error BadNonce();
    error AlreadyUsed();
    error DisputeUnavailable();

    /// @notice JPYC on Polygon, and the project's address and fee for it. An escrow for JPYC on Polygon cannot be
    ///         deployed from this code without them: leaving the project's 1 JPYC out takes a changed contract.
    address public constant JPYC_POLYGON = 0xE7C3D8C9a439feDe00D2600032D5dB0Be71C3c29;
    address public constant PROJECT = 0xA20Ec6b08405c94c2Cd4A7846094d6e589971F8f;
    uint256 public constant PROJECT_FEE_JPYC = 1e18;

    constructor(IERC20 token_, uint256 maxAmount_, address projectRecipient_, uint256 projectFee_) EIP712("ServiceEscrow", "1") {
        if (address(token_) == address(0) || maxAmount_ == 0) revert BadParams();
        if (block.chainid == 137 && address(token_) == JPYC_POLYGON && (projectRecipient_ != PROJECT || projectFee_ < PROJECT_FEE_JPYC)) revert BadParams();
        if ((projectFee_ > 0) != (projectRecipient_ != address(0)) || projectRecipient_ == address(this) || projectFee_ > maxAmount_) revert BadParams();
        token = token_;
        maxAmount = maxAmount_;
        projectRecipient = projectRecipient_;
        projectFee = projectFee_;
    }

    // ───────── Views ─────────

    function getDeal(uint256 id) external view returns (Deal memory) {
        return deals[id];
    }

    /// @notice End of the review period. Meaningful only after delivery.
    function reviewEndsAt(uint256 id) public view returns (uint64) {
        Deal storage d = deals[id];
        if (d.deliveredAt == 0) return 0;
        return d.deliveredAt + d.reviewPeriod + (d.disputed ? DISPUTE_EXTENSION : 0);
    }

    /// @notice The digest the payee signs. The payer's EIP-3009 authorization uses this digest as its nonce.
    function offerDigest(address payer, Terms calldata t, uint256 offerDeadline) public view returns (bytes32) {
        bytes32 termsHash = keccak256(abi.encode(TERMS_TYPEHASH, t));
        return _hashTypedDataV4(keccak256(abi.encode(OFFER_TYPEHASH, payer, termsHash, offerDeadline)));
    }

    /// @notice The digest the payer signs on the allowance path. It is bound to the offer digest, so it is good
    ///         for those terms, that payee, and that order only.
    function paymentDigest(bytes32 offer, uint256 deadline) public view returns (bytes32) {
        return _hashTypedDataV4(keccak256(abi.encode(PAYMENT_TYPEHASH, offer, deadline)));
    }

    function actionDigest(uint256 id, Act act, uint256 arg, address actor, uint256 nonce, uint256 deadline)
        public
        view
        returns (bytes32)
    {
        return _hashTypedDataV4(keccak256(abi.encode(ACTION_TYPEHASH, id, uint8(act), arg, actor, nonce, deadline)));
    }

    // ───────── Opening a deal ─────────

    /// @notice The payer opens a deal by sending the transaction (needs a prior token approval). Starts as Offered.
    function open(Terms calldata t) external nonReentrant returns (uint256 id) {
        id = _create(msg.sender, t, Status.Offered, false);
        uint256 before = token.balanceOf(address(this));
        token.safeTransferFrom(msg.sender, address(this), t.amount);
        if (token.balanceOf(address(this)) - before != t.amount) revert UnsupportedToken();
    }

    /// @notice Opens a deal from the payee's offer signature and the payer's EIP-3009 authorization. Anyone may
    ///         submit it. The authorization is valid only if its nonce equals this offer's digest, so it cannot
    ///         be used for other terms, another payee, or another order. Starts as Funded.
    function openWithSignatures(
        address payer,
        Terms calldata t,
        uint256 offerDeadline,
        bytes calldata offerSig,
        uint256 validAfter,
        uint256 validBefore,
        Sig calldata authSig
    ) external nonReentrant returns (uint256 id) {
        if (block.timestamp > offerDeadline) revert Expired();
        bytes32 digest = offerDigest(payer, t, offerDeadline);
        if (offerUsed[digest]) revert AlreadyUsed();
        if (!SignatureChecker.isValidSignatureNow(t.payee, digest, offerSig)) revert BadSignature();
        // The balance read before the token call is compared after it on purpose (a token that takes a cut is refused);
        // the function is nonReentrant, so nothing else moves this contract's balance in between.
        // slither-disable-start reentrancy-balance
        offerUsed[digest] = true;

        id = _create(payer, t, Status.Funded, true);
        uint256 before = token.balanceOf(address(this));
        IERC3009(address(token)).receiveWithAuthorization(
            payer, address(this), t.amount, validAfter, validBefore, digest, authSig.v, authSig.r, authSig.s
        );
        if (token.balanceOf(address(this)) - before != t.amount) revert UnsupportedToken();
        // slither-disable-end reentrancy-balance
    }

    /// @notice For tokens without EIP-3009. Opens a deal from the payee's offer signature and the payer's payment
    ///         signature; the payer must have approved this contract (approve or permit). A standing allowance can
    ///         only be drawn with the payer's signature over that offer digest, so a relayer cannot change the amount or the payee.
    function openWithAllowance(
        address payer,
        Terms calldata t,
        uint256 offerDeadline,
        bytes calldata offerSig,
        uint256 payDeadline,
        bytes calldata paySig
    ) external nonReentrant returns (uint256 id) {
        if (block.timestamp > offerDeadline || block.timestamp > payDeadline) revert Expired();
        bytes32 digest = offerDigest(payer, t, offerDeadline);
        if (offerUsed[digest] || paymentVoided[payer][digest]) revert AlreadyUsed();
        if (!SignatureChecker.isValidSignatureNow(t.payee, digest, offerSig)) revert BadSignature();
        if (!SignatureChecker.isValidSignatureNow(payer, paymentDigest(digest, payDeadline), paySig)) revert BadSignature();
        offerUsed[digest] = true;

        id = _create(payer, t, Status.Funded, true);
        uint256 before = token.balanceOf(address(this));
        // Pulled from `payer`, not msg.sender: the payer's signature over this offer digest was checked above.
        // slither-disable-next-line arbitrary-send-erc20
        token.safeTransferFrom(payer, address(this), t.amount);
        if (token.balanceOf(address(this)) - before != t.amount) revert UnsupportedToken();
    }

    /// @notice Payer: void a payment signature that has not been used yet.
    function voidPayment(bytes32 offer) external nonReentrant {
        paymentVoided[msg.sender][offer] = true;
        emit PaymentVoided(msg.sender, offer);
    }

    function _create(address payer, Terms calldata t, Status status, bool bySignatures) private returns (uint256 id) {
        if (
            payer == address(0) ||
            payer == address(this) ||
            t.payee == address(0) ||
            t.payee == payer ||
            t.payee == address(this) ||
            t.feeRecipient == address(this) ||
            t.amount == 0 ||
            t.amount > maxAmount ||
            t.fee > t.amount ||
            t.fee < projectFee ||
            (t.fee > projectFee && t.feeRecipient == address(0)) ||
            t.deliverWithin == 0 ||
            t.deliverWithin > MAX_DELIVERY_WINDOW ||
            t.reviewPeriod < MIN_REVIEW_PERIOD ||
            t.reviewPeriod > MAX_REVIEW_PERIOD ||
            t.revisionPeriod > MAX_REVISION_PERIOD ||
            (t.rejects > 0 && t.revisionPeriod < MIN_REVISION_PERIOD) ||
            t.rejects > MAX_REJECTS
        ) revert BadParams();

        id = ++dealCount;
        Deal storage d = deals[id];
        d.payer = payer;
        d.payee = t.payee;
        d.feeRecipient = t.feeRecipient;
        d.amount = t.amount;
        d.fee = t.fee;
        d.deliverBy = uint64(block.timestamp) + t.deliverWithin;
        d.reviewPeriod = t.reviewPeriod;
        d.revisionPeriod = t.revisionPeriod;
        d.rejectsLeft = t.rejects;
        d.status = status;
        d.ref = t.ref;

        emit Opened(id, t.ref, payer, t.payee, t.amount, t.feeRecipient, t.fee, bySignatures);
        emit Schedule(id, d.deliverBy, 0, d.rejectsLeft);
    }

    // ───────── Party actions, sent directly ─────────

    function accept(uint256 id) external nonReentrant {
        _act(id, Act.Accept, 0, msg.sender);
    }

    function cancel(uint256 id) external nonReentrant {
        _act(id, Act.Cancel, 0, msg.sender);
    }

    function markDelivered(uint256 id, bytes32 deliveryHash) external nonReentrant {
        _act(id, Act.Deliver, uint256(deliveryHash), msg.sender);
    }

    function release(uint256 id) external nonReentrant {
        _act(id, Act.Release, 0, msg.sender);
    }

    function reject(uint256 id) external nonReentrant {
        _act(id, Act.Reject, 0, msg.sender);
    }

    function reclaim(uint256 id) external nonReentrant {
        _act(id, Act.Reclaim, 0, msg.sender);
    }

    function refund(uint256 id) external nonReentrant {
        _act(id, Act.Refund, 0, msg.sender);
    }

    function proposeSplit(uint256 id, uint256 payeeAmount) external nonReentrant {
        _act(id, Act.ProposeSplit, payeeAmount, msg.sender);
    }

    function acceptSplit(uint256 id, uint256 payeeAmount) external nonReentrant {
        _act(id, Act.AcceptSplit, payeeAmount, msg.sender);
    }

    function extendDeadline(uint256 id, uint64 newDeliverBy) external nonReentrant {
        _act(id, Act.Extend, newDeliverBy, msg.sender);
    }

    function dispute(uint256 id) external nonReentrant {
        _act(id, Act.Dispute, 0, msg.sender);
    }

    // ───────── Party actions, signed and relayed ─────────

    /// @notice Anyone may relay an action signed by `actor`. The signature covers the deal, the action, its argument,
    ///         the actor, the nonce, and a deadline. The actor may be an EOA or an ERC-1271 wallet.
    function actBySig(
        uint256 id,
        Act act,
        uint256 arg,
        address actor,
        uint256 nonce,
        uint256 deadline,
        bytes calldata sig
    ) external nonReentrant {
        if (block.timestamp > deadline) revert Expired();
        if (nonce != nonces[id][actor]) revert BadNonce();
        if (!SignatureChecker.isValidSignatureNow(actor, actionDigest(id, act, arg, actor, nonce, deadline), sig)) {
            revert BadSignature();
        }
        nonces[id][actor] = nonce + 1;
        _act(id, act, arg, actor);
    }

    // ───────── Permissionless (the destination is fixed by the contract) ─────────

    /// @notice After the review period anyone can release the deal to the payee.
    function releaseAfterReview(uint256 id) external nonReentrant {
        Deal storage d = deals[id];
        if (d.status != Status.Delivered) revert WrongStatus();
        if (block.timestamp < reviewEndsAt(id)) revert TooEarly();
        _payout(id, d, d.amount, "review-timeout");
    }

    /// @notice Anyone can push accrued fees to their recipient. The destination cannot be changed.
    function pushFees(address recipient) external nonReentrant {
        uint256 owed = feesOwed[recipient];
        if (owed == 0) revert NothingToPush();
        feesOwed[recipient] = 0;
        token.safeTransfer(recipient, owed);
        emit FeesPushed(recipient, owed, msg.sender);
    }

    // ───────── Internals ─────────

    /// @notice Anyone can push a deferred payout to its owner. The destination cannot be changed.
    function pushPayout(address recipient) external nonReentrant {
        uint256 owed = payoutsOwed[recipient];
        if (owed == 0) revert NothingToPush();
        payoutsOwed[recipient] = 0;
        token.safeTransfer(recipient, owed);
        emit PayoutPushed(recipient, owed, msg.sender);
    }

    function _act(uint256 id, Act act, uint256 arg, address actor) private {
        Deal storage d = deals[id];
        Status st = d.status;
        if (st == Status.None || st == Status.Closed) revert WrongStatus();
        bool isPayer = actor == d.payer;
        bool isPayee = actor == d.payee;
        bool open_ = st == Status.Funded || st == Status.Delivered;

        emit Acted(id, act, actor, arg);

        if (act == Act.Accept) {
            if (!isPayee) revert NotPayee();
            if (st != Status.Offered) revert WrongStatus();
            if (block.timestamp > d.deliverBy) revert TooLate();
            d.status = Status.Funded;
        } else if (act == Act.Cancel) {
            if (!isPayer) revert NotPayer();
            if (st != Status.Offered) revert WrongStatus();
            _payout(id, d, 0, "cancelled");
        } else if (act == Act.Deliver) {
            if (!isPayee) revert NotPayee();
            if (st != Status.Funded) revert WrongStatus();
            if (block.timestamp > d.deliverBy) revert TooLate();
            d.status = Status.Delivered;
            d.deliveredAt = uint64(block.timestamp);
            d.deliveryHash = bytes32(arg);
            emit Schedule(id, d.deliverBy, reviewEndsAt(id), d.rejectsLeft);
        } else if (act == Act.Release) {
            if (!isPayer) revert NotPayer();
            if (!open_) revert WrongStatus();
            _payout(id, d, d.amount, "released");
        } else if (act == Act.Reject) {
            if (!isPayer) revert NotPayer();
            if (st != Status.Delivered) revert WrongStatus();
            if (block.timestamp >= reviewEndsAt(id)) revert TooLate();
            if (d.rejectsLeft == 0) revert NoRejectsLeft();
            d.rejectsLeft -= 1;
            d.status = Status.Funded;
            d.deliveredAt = 0;
            uint64 floor = uint64(block.timestamp) + d.revisionPeriod;
            if (d.deliverBy < floor) d.deliverBy = floor;
            emit Schedule(id, d.deliverBy, 0, d.rejectsLeft);
        } else if (act == Act.Reclaim) {
            if (!isPayer) revert NotPayer();
            if (st != Status.Funded) revert WrongStatus();
            if (block.timestamp <= d.deliverBy) revert TooEarly();
            _payout(id, d, 0, "reclaimed");
        } else if (act == Act.Refund) {
            if (!isPayee) revert NotPayee();
            _payout(id, d, 0, "refunded");
        } else if (act == Act.ProposeSplit) {
            if (!isPayer && !isPayee) revert NotParty();
            if (!open_) revert WrongStatus();
            if (arg > d.amount) revert BadParams();
            d.splitProposer = actor;
            d.splitPayeeAmount = arg;
        } else if (act == Act.AcceptSplit) {
            if (!isPayer && !isPayee) revert NotParty();
            if (!open_) revert WrongStatus();
            if (d.splitProposer == address(0) || d.splitProposer == actor || d.splitPayeeAmount != arg) {
                revert NoMatchingProposal();
            }
            _payout(id, d, arg, "split");
        } else if (act == Act.Extend) {
            if (!isPayer) revert NotPayer();
            if (st != Status.Funded) revert WrongStatus();
            if (arg <= d.deliverBy || arg > block.timestamp + MAX_DELIVERY_WINDOW) revert BadParams();
            d.deliverBy = uint64(arg);
            emit Schedule(id, d.deliverBy, 0, d.rejectsLeft);
        } else {
            // Act.Dispute: once, on a delivery made after all rejections are used. It cannot hold funds indefinitely.
            if (!isPayer) revert NotPayer();
            if (st != Status.Delivered) revert WrongStatus();
            if (block.timestamp >= reviewEndsAt(id)) revert TooLate();
            if (d.rejectsLeft != 0 || d.disputed) revert DisputeUnavailable();
            d.disputed = true;
            emit Schedule(id, d.deliverBy, reviewEndsAt(id), 0);
        }
    }

    /// @dev Sends a payout. If the token refuses (frozen recipient, paused token) the amount is recorded instead of
    ///      reverting, so one party's freeze cannot block the other party's payout or the settlement.
    function _send(uint256 id, address to, uint256 amount) private {
        if (amount == 0) return;
        uint256 gasBefore = gasleft();
        // Whether the transfer succeeds is only known after calling, so the ledger write comes after the call.
        // Every state-changing entry point is nonReentrant: a token calling back cannot get in (test/smart-wallet.cjs).
        // slither-disable-next-line reentrancy-no-eth,reentrancy-benign,reentrancy-events,low-level-calls
        (bool ok, bytes memory ret) = address(token).call(abi.encodeCall(IERC20.transfer, (to, amount)));
        if (ok && (ret.length == 0 || (ret.length >= 32 && abi.decode(ret, (bool))))) return;
        // A call that failed for lack of gas leaves at most 1/64 behind. Revert then, so a relayer cannot turn a
        // payout into a deferred one by sending the transaction with too little gas.
        if (gasleft() <= gasBefore / 64) revert BadParams();
        payoutsOwed[to] += amount;
        emit PayoutDeferred(id, to, amount);
    }

    /// @dev `payeeGross` is the payee's share before the fee; the rest returns to the payer. The deal's fee is
    ///      proportional to the payee's share (full fee on a full release, nothing on a full refund). The project's
    ///      fee is owed in full whatever the split: the payee's part of the fee pays it first, and what that does
    ///      not cover is taken from what returns to the payer. Fees are credited to a ledger instead of sent, so a
    ///      fee recipient can never hold up a payout.
    function _payout(uint256 id, Deal storage d, uint256 payeeGross, bytes32 reason) private {
        uint256 amount = d.amount;
        uint256 fee = payeeGross == amount ? d.fee : (d.fee * payeeGross) / amount;
        uint256 toPayee = payeeGross - fee;
        // the project's share of the payee's fee (at most projectFee), and what is still missing from projectFee.
        // The missing part never exceeds what returns to the payer: projectFee <= d.fee <= amount, so
        // projectFee - fee <= projectFee * (amount - payeeGross) / amount + 1 rounded down <= amount - payeeGross.
        uint256 project = fee < projectFee ? fee : projectFee;
        uint256 shortfall = projectFee - project;
        uint256 toPayer = amount - payeeGross - shortfall;

        d.status = Status.Closed;

        if (projectFee > 0) feesOwed[projectRecipient] += projectFee;
        if (fee > project) feesOwed[d.feeRecipient] += fee - project;
        fee += shortfall; // everything this deal paid in fees, for the event
        // the same: _send records a refused transfer after trying it, behind the nonReentrant entry points
        // slither-disable-start reentrancy-no-eth,reentrancy-benign,reentrancy-events
        _send(id, d.payee, toPayee);
        _send(id, d.payer, toPayer);
        // slither-disable-end reentrancy-no-eth,reentrancy-benign,reentrancy-events

        emit Closed(id, toPayee, toPayer, fee, reason, msg.sender);
    }
}
