// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";

interface IMintable {
    function mint(address to, uint256 amount) external;
}

/// @notice Test-only stand-in for the Kyber router: `swap` pulls tokenIn from the caller with transferFrom and pays a
/// configurable amount of tokenOut. Knobs: pay less or more, pay someone else, pull less than asked (leaves allowance)
/// or more than approved (must revert in the token), pay from its own balance (so a fee-on-transfer token taxes it).
contract MockKyberRouter {
    uint256 public payOut;
    address public payTo; // zero: pay msg.sender
    uint256 public shortPull; // pull amountIn - shortPull
    uint256 public extraPull; // pull amountIn + extraPull
    bool public payByTransfer; // true: transfer tokenOut from this router's balance instead of minting

    function setPayOut(uint256 v) external {
        payOut = v;
    }

    function setPayTo(address v) external {
        payTo = v;
    }

    function setShortPull(uint256 v) external {
        shortPull = v;
    }

    function setExtraPull(uint256 v) external {
        extraPull = v;
    }

    function setPayByTransfer(bool v) external {
        payByTransfer = v;
    }

    function swap(address tokenIn, address tokenOut, uint256 amountIn) external {
        uint256 pull = amountIn + extraPull - shortPull;
        if (pull != 0) require(IERC20(tokenIn).transferFrom(msg.sender, address(this), pull), "pull");
        address to = payTo == address(0) ? msg.sender : payTo;
        if (payOut == 0) return;
        if (payByTransfer) require(IERC20(tokenOut).transfer(to, payOut), "pay");
        else IMintable(tokenOut).mint(to, payOut);
    }

    function fail() external pure {
        revert("router says no");
    }
}
