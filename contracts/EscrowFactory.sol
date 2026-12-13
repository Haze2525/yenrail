// SPDX-License-Identifier: Apache-2.0
pragma solidity 0.8.28;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {ServiceEscrow} from "./ServiceEscrow.sol";

/// @title EscrowFactory: deploys one ServiceEscrow per token, cap and project fee at a deterministic address
/// @notice Anyone can call it. The same token and cap give the same address wherever the factory has the same
///         address. One escrow per token keeps a faulty or frozen token from affecting funds in other tokens.
///         The factory only deploys; it has no authority over the escrows it creates.
contract EscrowFactory {
    event Created(address indexed token, uint256 maxAmount, address projectRecipient, uint256 projectFee, address escrow);

    error AlreadyCreated();

    function create(IERC20 token, uint256 maxAmount, address projectRecipient, uint256 projectFee) external returns (address escrow) {
        if (addressOf(token, maxAmount, projectRecipient, projectFee).code.length != 0) revert AlreadyCreated();
        escrow = address(new ServiceEscrow{salt: bytes32(0)}(token, maxAmount, projectRecipient, projectFee));
        emit Created(address(token), maxAmount, projectRecipient, projectFee, escrow);
    }

    function addressOf(IERC20 token, uint256 maxAmount, address projectRecipient, uint256 projectFee) public view returns (address) {
        bytes32 init = keccak256(abi.encodePacked(type(ServiceEscrow).creationCode, abi.encode(token, maxAmount, projectRecipient, projectFee)));
        return address(uint160(uint256(keccak256(abi.encodePacked(bytes1(0xff), address(this), bytes32(0), init)))));
    }
}
