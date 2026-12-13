// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

/// @dev Test only. A price feed whose answer and time the test sets (the shape of a Chainlink aggregator).
contract MockFeed {
    uint8 public immutable decimals;
    int256 public answer;
    uint256 public updatedAt;

    constructor(uint8 decimals_, int256 answer_) {
        decimals = decimals_;
        answer = answer_;
        updatedAt = block.timestamp;
    }

    /// @dev A new price, as of now.
    function set(int256 answer_) external {
        answer = answer_;
        updatedAt = block.timestamp;
    }

    /// @dev Keep the price and say when it was last updated (to make it old, or fresh again).
    function setUpdatedAt(uint256 t) external {
        updatedAt = t;
    }

    function latestRoundData() external view returns (uint80, int256, uint256, uint256, uint80) {
        return (1, answer, updatedAt, updatedAt, 1);
    }
}
