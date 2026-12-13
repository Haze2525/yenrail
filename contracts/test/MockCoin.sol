// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {ERC20} from "@openzeppelin/contracts/token/ERC20/ERC20.sol";

/// @dev Test only. A coin with the decimals the test asks for (wrapped bitcoin has 8, wrapped ether 18).
contract MockCoin is ERC20 {
    uint8 private immutable _decimals;
    uint256 public cutBps; // share burned on every transfer, to check that a token that takes a cut is refused

    constructor(string memory name_, string memory symbol_, uint8 decimals_) ERC20(name_, symbol_) {
        _decimals = decimals_;
    }

    function decimals() public view override returns (uint8) {
        return _decimals;
    }

    function mint(address to, uint256 amount) external {
        _mint(to, amount);
    }

    function setCutBps(uint256 bps) external {
        cutBps = bps;
    }

    function _update(address from, address to, uint256 value) internal override {
        if (cutBps > 0 && from != address(0) && to != address(0)) {
            uint256 cut = (value * cutBps) / 10000;
            super._update(from, address(0), cut);
            super._update(from, to, value - cut);
        } else {
            super._update(from, to, value);
        }
    }
}
