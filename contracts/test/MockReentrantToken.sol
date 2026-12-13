// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {ERC20} from "@openzeppelin/contracts/token/ERC20/ERC20.sol";

/// @dev Test only. A hostile token: during a transfer it calls back into a target (the escrow)
///      with calldata chosen by the test, and records whether that reentrant call succeeded.
contract MockReentrantToken is ERC20 {
    address public hookTarget;
    bytes public hookData;
    bool public revertInHook;
    uint256 public hookCalls;
    uint256 public hookSuccesses;

    constructor() ERC20("Hostile", "HOST") {}

    function mint(address to, uint256 amount) external {
        _mint(to, amount);
    }

    function setHook(address target, bytes calldata data, bool revertAfter) external {
        hookTarget = target;
        hookData = data;
        revertInHook = revertAfter;
    }

    function _update(address from, address to, uint256 value) internal override {
        super._update(from, to, value);
        address target = hookTarget;
        if (target != address(0) && from == target) {
            hookTarget = address(0); // one shot, so the hook does not recurse forever
            hookCalls++;
            (bool ok, ) = target.call(hookData);
            if (ok) hookSuccesses++;
            if (revertInHook) revert("hostile token");
        }
    }
}
