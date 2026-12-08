// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

/// @title IHyvrBurner
/// @notice Receives the 5% burn slice (USDC) from the PerksBucket, buys $HYVR through the Kyber router with a
/// keeper-computed minimum out, and sends every $HYVR it holds to the dead address (spec 3.4).
interface IHyvrBurner {
    /// @notice `usdcIn` USDC bought HYVR; `hyvrOut` is every HYVR sent to DEAD in this call; `routeRef` ties it to the quote.
    event Burned(uint256 usdcIn, uint256 hyvrOut, bytes32 routeRef);

    error NotKeeper();
    error ZeroMinOut();
    error OverPerCall();
    error InsufficientOut();
    error ZeroAddress();
    error NoCode();
    /// @notice `burn` was called with `usdcIn == 0`.
    error ZeroAmount();
    /// @notice Constructor got `maxPerCall == 0` or the same address for HYVR and USDC.
    error BadConfig();

    /// @notice $HYVR (launchpad CA), immutable.
    function hyvr() external view returns (address);
    /// @notice The USDC token, immutable.
    function usdc() external view returns (address);
    /// @notice Kyber router on 99901 (VERIFIED in docs/research/chain-facts.md), immutable.
    function router() external view returns (address);
    /// @notice The burn keeper key (todo 14), the only caller of `burn`.
    function keeper() external view returns (address);
    /// @notice Most USDC one `burn` call may spend.
    function maxPerCall() external view returns (uint256);
    /// @notice 0x000000000000000000000000000000000000dEaD.
    function DEAD() external pure returns (address);
    /// @notice Keeper only. Approves exactly usdcIn to the router, calls it with routeData, checks the HYVR balance
    /// rose by >= minHyvrOut, resets the approval to 0, then sends every HYVR it holds to DEAD.
    function burn(uint256 usdcIn, bytes calldata routeData, uint256 minHyvrOut, bytes32 routeRef) external;
}
