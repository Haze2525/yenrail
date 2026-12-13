// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

interface ICoinPay {
    function payNative(address payable payee, bytes32 ref, address payable feeRecipient, uint256 fee) external payable;
}

/// @dev Test only. A payee that, on receiving the chain's coin, tries to pay through CoinPay again (re-entering it).
contract MockGreedyPayee {
    ICoinPay public immutable coinPay;

    constructor(ICoinPay coinPay_) {
        coinPay = coinPay_;
    }

    receive() external payable {
        coinPay.payNative{value: msg.value}(payable(address(this)), bytes32(uint256(1)), payable(address(0)), 0);
    }
}

/// @dev Test only. An address that refuses the chain's coin.
contract MockRefuser {
    receive() external payable {
        revert("no");
    }
}
