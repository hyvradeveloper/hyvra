// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

/// @title IHyperAddressRegistry
/// @notice Links a Hyvra account to a HyperCore address that consented by an EIP-712 signature. Only an account's
/// very first link is immediate; every later link (also after an unlink) waits CHANGE_DELAY; unlinking is
/// immediate. No owner, no pause.
interface IHyperAddressRegistry {
    /// @notice Link state of one account. `pending` only becomes `current` through `confirmChange`.
    struct Link {
        address current;
        address pending;
        uint64 pendingUntil;
    }

    event Linked(address indexed account, address indexed hyperAddress, uint256 nonce);
    event ChangeRequested(address indexed account, address indexed hyperAddress, uint64 pendingUntil, uint256 nonce);
    event ChangeConfirmed(address indexed account, address indexed hyperAddress);
    event ChangeCancelled(address indexed account);
    event Unlinked(address indexed account);

    error BadSignature();
    error ZeroAddress();
    error SameAddress();
    error NothingPending();
    error StillPending();
    error NotLinked();
    error BadDelay();

    /// @notice keccak256("LinkHyperAddress(address account,address hyperAddress,uint256 nonce)").
    function LINK_TYPEHASH() external pure returns (bytes32);

    /// @notice Delay between requesting and confirming a change of link (6 hours at launch).
    function CHANGE_DELAY() external view returns (uint64);

    /// @notice Next nonce the account's link signature must carry.
    function nonces(address account) external view returns (uint256);

    /// @notice Full link state of `account`.
    function linkOf(address account) external view returns (Link memory);

    /// @notice The address rewards go to: the current link only; a pending change never counts.
    function hyperAddressOf(address account) external view returns (address);

    /// @notice EIP-712 digest the HyperCore key signs for LinkHyperAddress(account, hyperAddress, nonce).
    function digest(address account, address hyperAddress, uint256 nonce) external view returns (bytes32);

    /// @notice msg.sender is the Hyvra account. `sig` is by `hyperAddress` over
    /// LinkHyperAddress(msg.sender, hyperAddress, nonces[msg.sender]). The account's first link ever (nonce 0)
    /// links now. Any later link, including one after unlink(), starts a change that takes effect after
    /// CHANGE_DELAY (ChangeRequested).
    function link(address hyperAddress, bytes calldata sig) external;

    /// @notice Anyone, at or after pendingUntil: the pending address becomes current.
    function confirmChange(address account) external;

    /// @notice The account drops its pending change; the current link stays.
    function cancelChange() external;

    /// @notice The account drops its current link and any pending change, at once. Reverts NotLinked when it has
    /// neither.
    function unlink() external;
}
