import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import type { Address, Hex } from 'viem';
import { buildRewardTree, rewardLeafHash, rewardProof } from './merkle';

type Vector = {
  types: string[];
  root: Hex;
  leaves: Array<{ account: Address; asset: Address; amount: string; leaf: Hex; proof: Hex[] }>;
};
// exported by todo 04 and checked by contracts/test/unit/RewardDistributor.t.sol test_MerkleVectorFromTs
const VECTOR = new URL('../../../../contracts/test/fixtures/reward-vector.json', import.meta.url).pathname;

test('TS tree matches Solidity vectors', () => {
  const v = JSON.parse(readFileSync(VECTOR, 'utf8')) as Vector;
  expect(v.types).toEqual(['address', 'address', 'uint256']);
  const tree = buildRewardTree(
    v.leaves.map((l) => ({ account: l.account, asset: l.asset, amount: BigInt(l.amount) })),
  );
  expect(tree.root).toBe(v.root);
  for (const l of v.leaves) {
    expect(rewardLeafHash(l.account, l.asset, BigInt(l.amount))).toBe(l.leaf);
    const p = rewardProof(tree, l.account, l.asset);
    expect(p).toEqual(l.proof);
    expect(tree.verify([l.account.toLowerCase(), l.asset.toLowerCase(), l.amount], p)).toBe(true);
  }
  // input order does not change the root
  const rev = buildRewardTree(
    [...v.leaves].reverse().map((l) => ({ account: l.account, asset: l.asset, amount: BigInt(l.amount) })),
  );
  expect(rev.root).toBe(v.root);
  // a duplicate (account, asset) or a zero amount is refused
  const l0 = v.leaves[0] as Vector['leaves'][number];
  expect(() =>
    buildRewardTree([
      { ...l0, amount: 1n },
      { ...l0, amount: 2n },
    ]),
  ).toThrow('duplicate');
  expect(() => buildRewardTree([{ ...l0, amount: 0n }])).toThrow();
});
