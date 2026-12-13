// SPDX-License-Identifier: Apache-2.0
pragma solidity 0.8.28;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {IERC20Permit} from "@openzeppelin/contracts/token/ERC20/extensions/IERC20Permit.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {EIP712} from "@openzeppelin/contracts/utils/cryptography/EIP712.sol";
import {SignatureChecker} from "@openzeppelin/contracts/utils/cryptography/SignatureChecker.sol";

/// @title Subscriptions: a payer signs one mandate; each period, anyone can collect that period's amount, once.
/// @notice No owner, no admin, no upgrade, no pause, no stored balances. The contract never holds tokens between
///         transactions. What it can take from a payer is fixed by the payer's own signature:
///
///         - at most `amount` per period, to the mandate's `payee` (less `fee` to `feeRecipient`);
///         - period k can be collected only from `start + k * interval` until `grace` seconds after that.
///           A period not collected in its window is skipped for good: nothing is ever charged late or twice;
///         - at most `periods` periods;
///         - nothing after the payer, the payee or the plan's canceller cancels.
///
///         The tokens move by `transferFrom`, so the payer gives this contract an allowance (EIP-2612 permit,
///         in the same transaction as the first collection, or an approve). The allowance is an upper bound the
///         payer chooses; the mandate is what limits each collection. Cancelling does not reset the allowance:
///         the payer can do that at the token, but nothing here can use it after a cancel.
contract Subscriptions is EIP712 {
    using SafeERC20 for IERC20;

    struct Plan {
        address token;
        address payer;
        address payee;
        uint256 amount; // per period, fee included
        address feeRecipient;
        uint256 fee; // per period, taken out of amount
        uint64 start; // the first period begins here
        uint32 interval; // seconds per period
        uint32 grace; // seconds after a period begins during which it can be collected
        uint32 periods; // how many periods at most
        bytes32 ref; // the shop's subscription reference
        address canceller; // may also cancel (the shop's server); it can never collect or redirect anything. 0 = none
    }

    struct Permit {
        uint256 value;
        uint256 deadline;
        uint8 v;
        bytes32 r;
        bytes32 s;
    }

    struct State {
        bool begun;
        bool cancelled;
        uint32 next; // the lowest period that may still be collected
        uint32 collected; // how many periods have been paid
    }

    bytes32 public constant PLAN_TYPEHASH = keccak256(
        "Plan(address token,address payer,address payee,uint256 amount,address feeRecipient,uint256 fee,uint64 start,uint32 interval,uint32 grace,uint32 periods,bytes32 ref,address canceller)"
    );
    bytes32 public constant MANDATE_TYPEHASH = keccak256(
        "Mandate(Plan plan,uint256 deadline)Plan(address token,address payer,address payee,uint256 amount,address feeRecipient,uint256 fee,uint64 start,uint32 interval,uint32 grace,uint32 periods,bytes32 ref,address canceller)"
    );
    bytes32 public constant CANCEL_TYPEHASH = keccak256("Cancel(bytes32 id,uint256 deadline)");

    mapping(bytes32 => State) public states;

    event Begun(bytes32 indexed id, address indexed payer, address indexed payee, bytes32 ref, Plan plan);
    event Collected(bytes32 indexed id, uint32 indexed period, uint256 amount, uint256 feePaid);
    event Cancelled(bytes32 indexed id, address indexed by);

    error BadPlan();
    error BadSignature();
    error Expired();
    error AlreadyBegun();
    error NotBegun();
    error IsCancelled();
    error NotDue();
    error WrongAmountReceived();
    error NotAParty();
    error Reentered();

    uint256 private entered = 1;

    modifier noReentry() {
        if (entered != 1) revert Reentered();
        entered = 2;
        _;
        entered = 1;
    }

    constructor() EIP712("Subscriptions", "1") {}

    // ───────── Views ─────────

    /// @notice The id of a plan: its EIP-712 struct hash. Any change to any field is a different subscription.
    function idOf(Plan calldata p) public pure returns (bytes32) {
        return keccak256(abi.encode(PLAN_TYPEHASH, p.token, p.payer, p.payee, p.amount, p.feeRecipient, p.fee, p.start, p.interval, p.grace, p.periods, p.ref, p.canceller));
    }

    /// @notice What the payer signs to begin a subscription.
    function mandateDigest(Plan calldata p, uint256 deadline) public view returns (bytes32) {
        return _hashTypedDataV4(keccak256(abi.encode(MANDATE_TYPEHASH, idOf(p), deadline)));
    }

    /// @notice What the payer or the payee signs to cancel.
    function cancelDigest(bytes32 id, uint256 deadline) public view returns (bytes32) {
        return _hashTypedDataV4(keccak256(abi.encode(CANCEL_TYPEHASH, id, deadline)));
    }

    /// @notice The period that is open for collection now, if any.
    function due(Plan calldata p) public view returns (bool open, uint32 period) {
        State memory st = states[idOf(p)];
        if (!st.begun || st.cancelled || block.timestamp < p.start) return (false, 0);
        // the division is the point: k is the whole number of periods that have begun
        // slither-disable-next-line divide-before-multiply
        uint256 k = (block.timestamp - p.start) / p.interval;
        if (k >= p.periods || k < st.next) return (false, 0);
        if (block.timestamp > uint256(p.start) + k * p.interval + p.grace) return (false, 0);
        return (true, uint32(k));
    }

    // ───────── Actions ─────────

    /// @notice Begin a subscription with the payer's mandate. Anyone may submit it; the result is the same.
    ///         With a permit, the allowance is set in the same transaction. The first period is collected if due.
    // begin and collect are noReentry. The one function a token could call back into is cancel, which only stops
    // collection: due() reads the cancelled flag afterwards, so a plan cancelled during the permit is not collected.
    // slither-disable-start reentrancy-no-eth
    function begin(Plan calldata p, uint256 deadline, bytes calldata mandateSig, Permit calldata permit) external noReentry returns (bytes32 id) {
        _checkPlan(p);
        if (block.timestamp > deadline) revert Expired();
        id = idOf(p);
        if (states[id].begun) revert AlreadyBegun();
        if (states[id].cancelled) revert IsCancelled();
        if (!SignatureChecker.isValidSignatureNow(p.payer, mandateDigest(p, deadline), mandateSig)) revert BadSignature();
        // begun before any call out, so nothing a token does during the permit can begin this plan a second time
        states[id].begun = true;
        if (permit.deadline != 0) {
            // a permit someone else already sent (front-running) is fine: the allowance is what matters
            try IERC20Permit(p.token).permit(p.payer, address(this), permit.value, permit.deadline, permit.v, permit.r, permit.s) {} catch {}
        }
        emit Begun(id, p.payer, p.payee, p.ref, p);
        (bool open, uint32 k) = due(p);
        if (open) _collect(id, p, k);
    }
    // slither-disable-end reentrancy-no-eth

    /// @notice Collect the period that is open now. Anyone may call it; the money goes only where the mandate says.
    function collect(Plan calldata p) external noReentry {
        bytes32 id = idOf(p);
        State memory st = states[id];
        if (!st.begun) revert NotBegun();
        if (st.cancelled) revert IsCancelled();
        (bool open, uint32 k) = due(p);
        if (!open) revert NotDue();
        _collect(id, p, k);
    }

    /// @notice The payer, the payee or the plan's canceller ends the subscription. Nothing can be collected after it.
    function cancel(Plan calldata p) external {
        if (!_party(p, msg.sender)) revert NotAParty();
        _cancel(idOf(p), msg.sender);
    }

    /// @notice The same with a signature, so the canceller needs no gas.
    function cancelBySig(Plan calldata p, address by, uint256 deadline, bytes calldata sig) external {
        if (!_party(p, by)) revert NotAParty();
        if (block.timestamp > deadline) revert Expired();
        bytes32 id = idOf(p);
        if (!SignatureChecker.isValidSignatureNow(by, cancelDigest(id, deadline), sig)) revert BadSignature();
        _cancel(id, by);
    }

    // ───────── Internals ─────────

    function _checkPlan(Plan calldata p) private view {
        if (
            p.token == address(0) || p.payer == address(0) || p.payee == address(0) || p.payee == address(this)
                || p.payer == p.payee || p.amount == 0 || p.fee >= p.amount || (p.fee != 0 && p.feeRecipient == address(0))
                || p.interval == 0 || p.periods == 0 || p.grace == 0 || p.grace > p.interval
        ) revert BadPlan();
    }

    function _party(Plan calldata p, address who) private pure returns (bool) {
        return who != address(0) && (who == p.payer || who == p.payee || who == p.canceller);
    }

    function _cancel(bytes32 id, address by) private {
        State storage st = states[id];
        if (st.cancelled) revert IsCancelled();
        // a plan can be cancelled before it begins: the mandate then can never be used
        st.cancelled = true;
        emit Cancelled(id, by);
    }

    function _collect(bytes32 id, Plan calldata p, uint32 k) private {
        State storage st = states[id];
        st.next = k + 1;
        st.collected += 1;
        IERC20 token = IERC20(p.token);
        uint256 beforeBalance = token.balanceOf(address(this));
        // Pulled from the payer named in the plan, not msg.sender: begin() checked the payer's signature over this plan,
        // and the plan fixes the amount, the period and where it goes.
        // slither-disable-next-line arbitrary-send-erc20
        token.safeTransferFrom(p.payer, address(this), p.amount);
        // tokens that take a cut on transfer are not supported: what arrived must be what the mandate says
        if (token.balanceOf(address(this)) - beforeBalance != p.amount) revert WrongAmountReceived();
        uint256 feePaid = 0;
        if (p.fee != 0) {
            // a refused fee transfer must not stop the payment (the same rule as PaySplitter)
            uint256 gasBefore = gasleft();
            (bool ok, bytes memory ret) = p.token.call(abi.encodeCall(IERC20.transfer, (p.feeRecipient, p.fee)));
            if (ok && (ret.length == 0 || (ret.length == 32 && abi.decode(ret, (bool))))) feePaid = p.fee;
            // A fee transfer that failed for lack of gas leaves at most 1/64 behind: revert then, so whoever sends the
            // transaction cannot skip the fee by choosing the gas.
            else if (gasleft() <= gasBefore / 64) revert BadPlan();
        }
        token.safeTransfer(p.payee, p.amount - feePaid);
        emit Collected(id, k, p.amount, feePaid);
    }
}
