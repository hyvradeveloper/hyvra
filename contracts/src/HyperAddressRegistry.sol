// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {EIP712} from "@openzeppelin/contracts/utils/cryptography/EIP712.sol";
import {ECDSA} from "@openzeppelin/contracts/utils/cryptography/ECDSA.sol";
import {IHyperAddressRegistry} from "./interfaces/IHyperAddressRegistry.sol";

/// @title HyperAddressRegistry
/// @notice Owner-less registry linking a Hyvra account to the HyperCore address that receives its USDC rewards.
/// The HyperCore key consents to each link with an EIP-712 signature, so a link can only point at an address
/// whose key signed for this account, this nonce, this chain and this contract. Only the very first link of an
/// account is immediate. Every later link (a change, or a link after an unlink) waits CHANGE_DELAY (6 h for the
/// 2-day run, spec 72 h) and emits ChangeRequested, so a taken-over account cannot redirect rewards at once, not
/// even by unlink() then link(); unlinking is immediate and clears any pending change.
contract HyperAddressRegistry is IHyperAddressRegistry, EIP712 {
    bytes32 private constant _LINK_TYPEHASH =
        keccak256("LinkHyperAddress(address account,address hyperAddress,uint256 nonce)");

    /// @notice Shortest accepted change delay.
    uint64 public constant MIN_CHANGE_DELAY = 1 hours;
    /// @notice Longest accepted change delay.
    uint64 public constant MAX_CHANGE_DELAY = 7 days;

    uint64 private immutable _changeDelay;

    mapping(address account => uint256) private _nonces;
    mapping(address account => Link) private _links;

    /// @param changeDelay seconds between a change request and its confirmation, in [1 hours, 7 days]
    constructor(uint64 changeDelay) EIP712("HyvraHyperAddressRegistry", "1") {
        if (changeDelay < MIN_CHANGE_DELAY || changeDelay > MAX_CHANGE_DELAY) revert BadDelay();
        _changeDelay = changeDelay;
    }

    /// @inheritdoc IHyperAddressRegistry
    function LINK_TYPEHASH() external pure returns (bytes32) {
        return _LINK_TYPEHASH;
    }

    /// @inheritdoc IHyperAddressRegistry
    function CHANGE_DELAY() external view returns (uint64) {
        return _changeDelay;
    }

    /// @inheritdoc IHyperAddressRegistry
    function nonces(address account) external view returns (uint256) {
        return _nonces[account];
    }

    /// @inheritdoc IHyperAddressRegistry
    function linkOf(address account) external view returns (Link memory) {
        return _links[account];
    }

    /// @inheritdoc IHyperAddressRegistry
    function hyperAddressOf(address account) external view returns (address) {
        return _links[account].current;
    }

    /// @inheritdoc IHyperAddressRegistry
    function digest(address account, address hyperAddress, uint256 nonce) public view returns (bytes32) {
        return _hashTypedDataV4(keccak256(abi.encode(_LINK_TYPEHASH, account, hyperAddress, nonce)));
    }

    /// @inheritdoc IHyperAddressRegistry
    function link(address hyperAddress, bytes calldata sig) external {
        if (hyperAddress == address(0)) revert ZeroAddress();
        Link storage l = _links[msg.sender];
        if (hyperAddress == l.current) revert SameAddress();

        uint256 nonce = _nonces[msg.sender];
        _verify(digest(msg.sender, hyperAddress, nonce), hyperAddress, sig);
        _nonces[msg.sender] = nonce + 1;

        // nonce == 0 means this account has never linked (the nonce only moves on a successful link), so it is
        // the only immediate case. After an unlink the nonce stays above 0 and the link goes the pending path.
        if (nonce == 0) {
            l.current = hyperAddress;
            emit Linked(msg.sender, hyperAddress, nonce);
        } else {
            uint64 until = uint64(block.timestamp) + _changeDelay;
            l.pending = hyperAddress;
            l.pendingUntil = until;
            emit ChangeRequested(msg.sender, hyperAddress, until, nonce);
        }
    }

    /// @inheritdoc IHyperAddressRegistry
    function confirmChange(address account) external {
        Link storage l = _links[account];
        address next = l.pending;
        if (next == address(0)) revert NothingPending();
        if (block.timestamp < l.pendingUntil) revert StillPending();
        l.current = next;
        l.pending = address(0);
        l.pendingUntil = 0;
        emit ChangeConfirmed(account, next);
    }

    /// @inheritdoc IHyperAddressRegistry
    function cancelChange() external {
        Link storage l = _links[msg.sender];
        if (l.pending == address(0)) revert NothingPending();
        l.pending = address(0);
        l.pendingUntil = 0;
        emit ChangeCancelled(msg.sender);
    }

    /// @inheritdoc IHyperAddressRegistry
    function unlink() external {
        Link storage l = _links[msg.sender];
        if (l.current == address(0) && l.pending == address(0)) revert NotLinked();
        delete _links[msg.sender];
        emit Unlinked(msg.sender);
    }

    /// @dev 65-byte ECDSA only (HyperCore addresses are EOAs); OZ rejects high s and a bad v.
    function _verify(bytes32 hash, address signer, bytes calldata sig) private pure {
        if (sig.length != 65) revert BadSignature();
        // slither-disable-next-line unused-return -- the third value only details the error we already check
        (address recovered, ECDSA.RecoverError err,) = ECDSA.tryRecoverCalldata(hash, sig);
        if (err != ECDSA.RecoverError.NoError || recovered != signer) revert BadSignature();
    }
}
