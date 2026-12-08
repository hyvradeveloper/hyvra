// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {Address} from "@openzeppelin/contracts/utils/Address.sol";
import {ReentrancyGuardTransient} from "@openzeppelin/contracts/utils/ReentrancyGuardTransient.sol";
import {IHyvrBurner} from "./interfaces/IHyvrBurner.sol";

/// @title HyvrBurner
/// @notice Burn target of the PerksBucket. The keeper (todo 14) buys $HYVR with held USDC through the immutable Kyber
/// router, at most `maxPerCall` per call and at least `minHyvrOut` received (computed off chain from a Kyber quote with
/// at most 2% impact), then every HYVR held goes to the dead address (the launchpad token may lack `burn`).
/// @dev No owner, no pause, no upgrade. USDC leaves only through an exact, reset-to-zero router approval; HYVR leaves
/// only to DEAD. Deployed in phase 2.
contract HyvrBurner is IHyvrBurner, ReentrancyGuardTransient {
    using SafeERC20 for IERC20;

    address private constant _DEAD = 0x000000000000000000000000000000000000dEaD;

    /// @inheritdoc IHyvrBurner
    address public immutable hyvr;
    /// @inheritdoc IHyvrBurner
    address public immutable usdc;
    /// @inheritdoc IHyvrBurner
    address public immutable router;
    /// @inheritdoc IHyvrBurner
    address public immutable keeper;
    /// @inheritdoc IHyvrBurner
    uint256 public immutable maxPerCall;

    constructor(IERC20 hyvr_, IERC20 usdc_, address router_, address keeper_, uint256 maxPerCall_) {
        if (
            address(hyvr_) == address(0) || address(usdc_) == address(0) || router_ == address(0)
                || keeper_ == address(0)
        ) {
            revert ZeroAddress();
        }
        if (address(hyvr_).code.length == 0 || address(usdc_).code.length == 0 || router_.code.length == 0) {
            revert NoCode();
        }
        if (maxPerCall_ == 0 || address(hyvr_) == address(usdc_)) revert BadConfig();
        hyvr = address(hyvr_);
        usdc = address(usdc_);
        router = router_;
        keeper = keeper_;
        maxPerCall = maxPerCall_;
    }

    /// @inheritdoc IHyvrBurner
    function DEAD() external pure returns (address) {
        return _DEAD;
    }

    /// @inheritdoc IHyvrBurner
    /// @custom:privileged can: spend up to maxPerCall of held burn USDC per call through the fixed router, for at least minHyvrOut HYVR (> 0), all of which goes to DEAD | cannot: send USDC anywhere but the router (exact approval, reset to 0), send HYVR anywhere but DEAD, call any contract but the router, or spend more than maxPerCall in one call
    function burn(uint256 usdcIn, bytes calldata routeData, uint256 minHyvrOut, bytes32 routeRef)
        external
        nonReentrant
    {
        if (msg.sender != keeper) revert NotKeeper();
        if (usdcIn == 0) revert ZeroAmount();
        if (minHyvrOut == 0) revert ZeroMinOut();
        if (usdcIn > maxPerCall) revert OverPerCall();

        IERC20 u = IERC20(usdc);
        IERC20 h = IERC20(hyvr);
        uint256 hyvrBefore = h.balanceOf(address(this));

        u.forceApprove(router, usdcIn);
        // The router's return data is not trusted: the HYVR balance delta below is the only check that counts.
        // slither-disable-next-line unused-return
        Address.functionCall(router, routeData);
        u.forceApprove(router, 0);

        uint256 out = h.balanceOf(address(this));
        if (out < hyvrBefore || out - hyvrBefore < minHyvrOut) revert InsufficientOut();

        emit Burned(usdcIn, out, routeRef);
        h.safeTransfer(_DEAD, out);
    }
}
