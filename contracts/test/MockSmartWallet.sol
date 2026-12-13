// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {ECDSA} from "@openzeppelin/contracts/utils/cryptography/ECDSA.sol";

/// @dev Test only. A minimal smart-contract wallet: one owner key, ERC-1271 signature validation,
///      and an `exec` so the owner can make the wallet call other contracts.
contract MockSmartWallet {
    address public immutable owner;
    bool public broken; // when true, isValidSignature answers with a wrong magic value

    constructor(address owner_) {
        owner = owner_;
    }

    function setBroken(bool value) external {
        broken = value;
    }

    function isValidSignature(bytes32 hash, bytes calldata signature) external view returns (bytes4) {
        if (broken) return 0xffffffff;
        (address signer, ECDSA.RecoverError err, ) = ECDSA.tryRecover(hash, signature);
        return err == ECDSA.RecoverError.NoError && signer == owner ? bytes4(0x1626ba7e) : bytes4(0xffffffff);
    }

    function exec(address to, bytes calldata data) external returns (bytes memory) {
        require(msg.sender == owner, "not owner");
        (bool ok, bytes memory ret) = to.call(data);
        require(ok, "call failed");
        return ret;
    }
}
