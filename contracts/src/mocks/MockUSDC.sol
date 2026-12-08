// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {ERC20} from "@openzeppelin/contracts/token/ERC20/ERC20.sol";

/// @notice Test and testnet-only USDC stand-in: 6 decimals, open `mint`, and `blacklist(address)` that makes any
/// transfer to or from that address revert (the FiatToken shape).
/// The USDC on Elysium has no blacklist today (chain-facts F5, 2026-12-07) but its beacon owner can upgrade it,
/// so tests use this to prove a blocked refund or claim recipient cannot lock other users. Never deploy to mainnet.
contract MockUSDC is ERC20 {
    error Blacklisted(address account);

    mapping(address account => bool blocked) public isBlacklisted;

    constructor() ERC20("USD Coin", "USDC") {}

    function decimals() public pure override returns (uint8) {
        return 6;
    }

    function mint(address to, uint256 amount) external {
        _mint(to, amount);
    }

    function blacklist(address account) external {
        isBlacklisted[account] = true;
    }

    function unBlacklist(address account) external {
        isBlacklisted[account] = false;
    }

    function _update(address from, address to, uint256 value) internal override {
        if (isBlacklisted[from]) revert Blacklisted(from);
        if (isBlacklisted[to]) revert Blacklisted(to);
        super._update(from, to, value);
    }
}
