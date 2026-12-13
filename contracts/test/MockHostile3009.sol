// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {ERC20} from "@openzeppelin/contracts/token/ERC20/ERC20.sol";

/// @dev Test only. A hostile token for PaySplitter: receiveWithAuthorization checks no signature, a transfer out
///      of the hook target calls back into it with calldata chosen by the test, and transfers to one address can
///      be made to return false (a token that reports failure without reverting).
contract MockHostile3009 is ERC20 {
    address public hookTarget;
    bytes public hookData;
    uint256 public hookCalls;
    uint256 public hookSuccesses;
    address public refuseTo;
    bool public noReturn; // behave like tokens whose transfer returns nothing

    constructor() ERC20("Hostile", "HOST") {}

    function mint(address to, uint256 amount) external {
        _mint(to, amount);
    }

    function setHook(address target, bytes calldata data) external {
        hookTarget = target;
        hookData = data;
    }

    function setRefuseTo(address who) external {
        refuseTo = who;
    }

    function setNoReturn(bool value) external {
        noReturn = value;
    }

    function receiveWithAuthorization(address from, address to, uint256 value, uint256, uint256, bytes32, uint8, bytes32, bytes32) external {
        _transfer(from, to, value);
    }

    function transfer(address to, uint256 value) public override returns (bool) {
        if (to == refuseTo) return false;
        bool ok = super.transfer(to, value);
        if (noReturn) {
            assembly {
                return(0, 0)
            }
        }
        return ok;
    }

    function _update(address from, address to, uint256 value) internal override {
        super._update(from, to, value);
        address target = hookTarget;
        if (target != address(0) && from == target) {
            hookTarget = address(0); // one shot
            hookCalls++;
            (bool ok, ) = target.call(hookData);
            if (ok) hookSuccesses++;
        }
    }
}
