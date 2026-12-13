// SPDX-License-Identifier: Apache-2.0
pragma solidity 0.8.28;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";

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

/// @title PaySplitter: one signature pays a shop and a fee in the same transaction.
/// @notice The payer signs a single EIP-3009 authorization to this contract. In one transaction the contract
///         receives the amount and sends it on: the fee to the fee recipient, the rest to the payee.
///         It keeps nothing between transactions. No owner, no admin, no upgrade, no pause, no stored balances.
///
///         What the payer's signature fixes: the token (its EIP-712 domain), the payer, this contract as the
///         receiver, the amount, the validity window, and a nonce. The nonce is computed here from the payee,
///         the order reference, the fee recipient and the fee, so whoever submits the signature cannot change
///         any of them: a different payee or fee gives a different nonce and the token rejects the signature.
///
///         The fee can never block a payment: if the token refuses the fee transfer (a frozen fee recipient),
///         the payee receives the full amount instead.
contract PaySplitter {
    using SafeERC20 for IERC20;

    struct Payment {
        address token; // an EIP-3009 token (JPYC, USDC)
        address payer;
        address payee;
        uint256 amount; // what the payer pays in total, fee included
        bytes32 ref; // the shop's order or invoice reference
        address feeRecipient;
        uint256 fee; // taken out of amount
    }

    struct Auth {
        uint256 validAfter;
        uint256 validBefore;
        uint8 v;
        bytes32 r;
        bytes32 s;
    }

    /// @notice One payment. `feePaid` is 0 when there was no fee or the token refused the fee transfer.
    event Paid(
        bytes32 indexed ref,
        address indexed payer,
        address indexed payee,
        address token,
        uint256 amount,
        address feeRecipient,
        uint256 feePaid
    );

    error BadTerms();
    error Reentered();
    error WrongAmountReceived();

    uint256 private entered = 1;

    /// @notice The EIP-3009 nonce a payer signs for these terms.
    function nonceOf(address payee, bytes32 ref, address feeRecipient, uint256 fee) public pure returns (bytes32) {
        return keccak256(abi.encode(payee, ref, feeRecipient, fee));
    }

    /// @notice Anyone may submit a payer's signed payment. The outcome is the same whoever sends it.
    // `entered` is the reentrancy guard itself (set on the first line, cleared on the last), and the balance read
    // before the token call is compared after it on purpose: that is how a token that takes a cut is refused.
    // slither-disable-start reentrancy-no-eth,reentrancy-balance
    function pay(Payment calldata p, Auth calldata a) external {
        if (entered != 1) revert Reentered();
        entered = 2;

        if (
            p.payee == address(0) || p.payee == address(this) || p.amount == 0 || p.fee >= p.amount
                || (p.fee != 0 && p.feeRecipient == address(0))
        ) revert BadTerms();

        IERC20 token = IERC20(p.token);
        uint256 beforeBalance = token.balanceOf(address(this));
        IERC3009(p.token).receiveWithAuthorization(
            p.payer,
            address(this),
            p.amount,
            a.validAfter,
            a.validBefore,
            nonceOf(p.payee, p.ref, p.feeRecipient, p.fee),
            a.v,
            a.r,
            a.s
        );
        // tokens that take a cut on transfer are not supported: what arrived must be what was signed
        if (token.balanceOf(address(this)) - beforeBalance != p.amount) revert WrongAmountReceived();

        uint256 feePaid = 0;
        if (p.fee != 0) {
            // a refused fee transfer must not stop the payment
            uint256 gasBefore = gasleft();
            (bool ok, bytes memory ret) = p.token.call(abi.encodeCall(IERC20.transfer, (p.feeRecipient, p.fee)));
            if (ok && (ret.length == 0 || (ret.length == 32 && abi.decode(ret, (bool))))) feePaid = p.fee;
            // A fee transfer that failed for lack of gas leaves at most 1/64 behind: revert then, so whoever sends the
            // transaction cannot skip the fee by choosing the gas.
            else if (gasleft() <= gasBefore / 64) revert BadTerms();
        }
        token.safeTransfer(p.payee, p.amount - feePaid);

        emit Paid(p.ref, p.payer, p.payee, p.token, p.amount, p.feeRecipient, feePaid);
        entered = 1;
    }
    // slither-disable-end reentrancy-no-eth,reentrancy-balance
}
