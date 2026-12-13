// SPDX-License-Identifier: Apache-2.0
pragma solidity 0.8.28;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {IERC20Permit} from "@openzeppelin/contracts/token/ERC20/extensions/IERC20Permit.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";

/// @title CoinPay: pay a shop in the chain's own coin, or in any token, with an order reference and a fee.
/// @notice PaySplitter does this for tokens that carry signed transfers (JPYC, USDC). This contract does it for
///         everything else: the chain's coin (POL, ETH), which no issuer can freeze, and plain ERC-20 tokens.
///         The buyer sends one transaction; in it the amount goes on to the shop, the fee to the fee recipient,
///         and a `Paid` event records the order reference. The event has the same shape as PaySplitter's, with
///         the zero address standing for the chain's coin.
///
///         It keeps nothing between transactions. No owner, no admin, no upgrade, no pause, no price feed: what
///         an order costs in a given coin is the shop's own quote, checked by the shop when it reads the event.
///
///         The fee can never block a payment: if the fee recipient refuses it, the shop receives the full amount.
///         The same payment (payee, reference, token, amount, fee recipient and fee) cannot be made twice, so a buyer
///         who sends again by mistake is refused instead of charged again. The fee is part of that, so a stranger
///         cannot use up an order's payment by sending it with a fee of their own.
contract CoinPay {
    using SafeERC20 for IERC20;

    /// @dev The chain's coin, in the `token` field of the event.
    address public constant NATIVE = address(0);

    /// @notice Payments already made: keccak256(payee, ref, token, amount, feeRecipient, fee).
    mapping(bytes32 => bool) public paid;

    uint256 private _entered = 1;

    event Paid(bytes32 indexed ref, address indexed payer, address indexed payee, address token, uint256 amount, address feeRecipient, uint256 feePaid);

    error BadPayment();
    error AlreadyPaid();
    error TransferFailed();
    error TransferTookACut();
    error Reentered();

    modifier once() {
        if (_entered != 1) revert Reentered();
        _entered = 2;
        _;
        _entered = 1;
    }

    /// @notice Pay `payee` the value sent with the call, less `fee` to `feeRecipient`.
    /// @param ref the order's reference (the shop's invoice id, hashed)
    function payNative(address payable payee, bytes32 ref, address payable feeRecipient, uint256 fee) external payable once {
        uint256 amount = msg.value;
        _check(payee, ref, NATIVE, amount, feeRecipient, fee);
        uint256 feePaid = 0;
        if (fee != 0) {
            // a fee recipient that refuses the coin must not stop the payment
            uint256 gasBefore = gasleft();
            // the caller's own coin, sent with this call, to the fee recipient the caller named: nothing is held here
            // slither-disable-next-line arbitrary-send-eth
            (bool sent,) = feeRecipient.call{value: fee}("");
            if (sent) feePaid = fee;
            // A fee transfer that failed for lack of gas leaves at most 1/64 behind: revert then, so whoever sends the
            // transaction cannot skip the fee by choosing the gas.
            else if (gasleft() <= gasBefore / 64) revert BadPayment();
        }
        (bool ok,) = payee.call{value: amount - feePaid}("");
        if (!ok) revert TransferFailed();
        emit Paid(ref, msg.sender, payee, NATIVE, amount, feeRecipient, feePaid);
    }

    /// @notice Pay `payee` `amount` of `token` from the caller (approve this contract first), less the fee.
    function payToken(IERC20 token, address payee, uint256 amount, bytes32 ref, address feeRecipient, uint256 fee) public once {
        if (address(token) == NATIVE) revert BadPayment();
        _check(payee, ref, address(token), amount, feeRecipient, fee);
        uint256 before = token.balanceOf(address(this));
        token.safeTransferFrom(msg.sender, address(this), amount);
        if (token.balanceOf(address(this)) - before != amount) revert TransferTookACut();
        uint256 feePaid = 0;
        if (fee != 0) {
            // a frozen fee recipient must not stop the payment
            uint256 gasBefore = gasleft();
            (bool sent, bytes memory out) = address(token).call(abi.encodeCall(IERC20.transfer, (feeRecipient, fee)));
            if (sent && (out.length == 0 || (out.length == 32 && abi.decode(out, (bool))))) feePaid = fee;
            // A fee transfer that failed for lack of gas leaves at most 1/64 behind: revert then, so whoever sends the
            // transaction cannot skip the fee by choosing the gas.
            else if (gasleft() <= gasBefore / 64) revert BadPayment();
        }
        token.safeTransfer(payee, amount - feePaid);
        emit Paid(ref, msg.sender, payee, address(token), amount, feeRecipient, feePaid);
    }

    /// @notice The same, with the approval given by signature in the same transaction (tokens with EIP-2612 permit).
    function payTokenWithPermit(IERC20 token, address payee, uint256 amount, bytes32 ref, address feeRecipient, uint256 fee, uint256 deadline, uint8 v, bytes32 r, bytes32 s) external {
        // someone may have used the permit already (it is public once sent): the allowance is then in place
        try IERC20Permit(address(token)).permit(msg.sender, address(this), amount, deadline, v, r, s) {} catch {}
        payToken(token, payee, amount, ref, feeRecipient, fee);
    }

    function _check(address payee, bytes32 ref, address token, uint256 amount, address feeRecipient, uint256 fee) private {
        if (payee == address(0) || payee == address(this) || amount == 0 || fee >= amount) revert BadPayment();
        if (fee != 0 && feeRecipient == address(0)) revert BadPayment();
        bytes32 key = keccak256(abi.encode(payee, ref, token, amount, feeRecipient, fee));
        if (paid[key]) revert AlreadyPaid();
        paid[key] = true;
    }
}
