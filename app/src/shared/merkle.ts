import { StandardMerkleTree } from '@openzeppelin/merkle-tree';
import { type Address, encodeAbiParameters, type Hex, keccak256 } from 'viem';

/** Cumulative claims tree. Leaf = keccak256(bytes.concat(keccak256(abi.encode(owner, cumulative)))). */
export const TREE_TYPES = ['address', 'uint256'] as const;

export interface MerkleEntry {
  owner: Address;
  cumulative: bigint;
}

type Tree = StandardMerkleTree<[string, string]>;
export type ClaimsTree = Tree;

/** Owners are lowercased, entries sorted by owner (ascending), duplicates rejected. */
export function buildTree(entries: MerkleEntry[]): Tree {
  const rows = entries
    .map((e) => [e.owner.toLowerCase(), e.cumulative.toString()] as [string, string])
    .sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
  for (let i = 1; i < rows.length; i++)
    if (rows[i]?.[0] === rows[i - 1]?.[0]) throw new Error(`duplicate owner ${rows[i]?.[0]}`);
  return StandardMerkleTree.of(rows, [...TREE_TYPES]);
}

/** The Solidity double hash. */
export function leafHash(owner: Address, cumulative: bigint): Hex {
  const inner = keccak256(
    encodeAbiParameters(
      [{ type: 'address' }, { type: 'uint256' }],
      [owner.toLowerCase() as Address, cumulative],
    ),
  );
  return keccak256(inner);
}
/** Name used by B8. */
export const leafFor = leafHash;

export function proofFor(tree: Tree, owner: Address): Hex[] {
  const o = owner.toLowerCase();
  for (const [i, v] of tree.entries()) if (v[0] === o) return tree.getProof(i) as Hex[];
  throw new Error(`owner ${o} not in tree`);
}

export function treeToJson(tree: Tree): ReturnType<Tree['dump']> {
  return tree.dump();
}

export function treeFromJson(json: ReturnType<Tree['dump']>): Tree {
  return StandardMerkleTree.load(json) as Tree;
}

// ---------------------------------------------------------------- Hyvra per-epoch reward tree (todo 04/13)

/**
 * RewardDistributor leaf (contracts/src/RewardDistributor.sol `_claim`):
 * keccak256(bytes.concat(keccak256(abi.encode(account, asset, amount)))); asset address(0) = native HYPE.
 */
export const REWARD_TREE_TYPES = ['address', 'address', 'uint256'] as const;
export type RewardRow = { account: Address; asset: Address; amount: bigint };
type RewardTree = StandardMerkleTree<[string, string, string]>;
export type RewardMerkleTree = RewardTree;

/** Rows are lowercased and sorted (account, asset); a duplicate (account, asset) or a zero amount is refused. */
export function buildRewardTree(rows: RewardRow[]): RewardTree {
  if (rows.length === 0) throw new Error('reward tree needs at least one leaf');
  const vals = rows
    .map((r) => {
      if (r.amount <= 0n) throw new Error('reward leaf amount must be positive');
      return [r.account.toLowerCase(), r.asset.toLowerCase(), r.amount.toString()] as [
        string,
        string,
        string,
      ];
    })
    .sort((a, b) => (a[0] + a[1] < b[0] + b[1] ? -1 : a[0] + a[1] > b[0] + b[1] ? 1 : 0));
  for (let i = 1; i < vals.length; i++)
    if (vals[i]?.[0] === vals[i - 1]?.[0] && vals[i]?.[1] === vals[i - 1]?.[1])
      throw new Error(`duplicate reward leaf ${vals[i]?.[0]} ${vals[i]?.[1]}`);
  return StandardMerkleTree.of(vals, [...REWARD_TREE_TYPES]);
}

export function rewardLeafHash(account: Address, asset: Address, amount: bigint): Hex {
  return keccak256(
    keccak256(
      encodeAbiParameters(
        [{ type: 'address' }, { type: 'address' }, { type: 'uint256' }],
        [account.toLowerCase() as Address, asset.toLowerCase() as Address, amount],
      ),
    ),
  );
}

export function rewardProof(tree: RewardTree, account: Address, asset: Address): Hex[] {
  const a = account.toLowerCase();
  const s = asset.toLowerCase();
  for (const [i, v] of tree.entries()) if (v[0] === a && v[1] === s) return tree.getProof(i) as Hex[];
  throw new Error(`no reward leaf for ${a} ${s}`);
}
