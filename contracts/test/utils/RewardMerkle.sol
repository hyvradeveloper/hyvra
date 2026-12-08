// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

/// @notice Test-only Merkle builder matching OZ MerkleProof (sorted-pair keccak) and the StandardMerkleTree leaf
///         keccak256(bytes.concat(keccak256(abi.encode(account, asset, amount)))). Odd nodes are promoted unchanged,
///         so any leaf order gives valid proofs.
library RewardMerkle {
    struct Leaf {
        address account;
        address asset;
        uint256 amount;
    }

    function leafHash(address account, address asset, uint256 amount) internal pure returns (bytes32) {
        return keccak256(bytes.concat(keccak256(abi.encode(account, asset, amount))));
    }

    function hashes(Leaf[] memory leaves) internal pure returns (bytes32[] memory h) {
        h = new bytes32[](leaves.length);
        for (uint256 i = 0; i < leaves.length; ++i) {
            h[i] = leafHash(leaves[i].account, leaves[i].asset, leaves[i].amount);
        }
    }

    function root(bytes32[] memory layer) internal pure returns (bytes32) {
        require(layer.length > 0, "empty");
        while (layer.length > 1) layer = _up(layer);
        return layer[0];
    }

    function proof(bytes32[] memory layer, uint256 index) internal pure returns (bytes32[] memory p) {
        bytes32[] memory buf = new bytes32[](64);
        uint256 n;
        while (layer.length > 1) {
            uint256 sib = index ^ 1;
            if (sib < layer.length) buf[n++] = layer[sib];
            layer = _up(layer);
            index /= 2;
        }
        p = new bytes32[](n);
        for (uint256 i = 0; i < n; ++i) {
            p[i] = buf[i];
        }
    }

    function _up(bytes32[] memory layer) private pure returns (bytes32[] memory next) {
        next = new bytes32[]((layer.length + 1) / 2);
        for (uint256 i = 0; i < next.length; ++i) {
            uint256 l = 2 * i;
            if (l + 1 < layer.length) {
                bytes32 x = layer[l];
                bytes32 y = layer[l + 1];
                next[i] = x < y ? keccak256(abi.encode(x, y)) : keccak256(abi.encode(y, x));
            } else {
                next[i] = layer[l];
            }
        }
    }
}
