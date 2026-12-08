// Generates contracts/test/fixtures/reward-vector.json: an OZ StandardMerkleTree over
// ['address', 'address', 'uint256'] = (account, asset, amount) with 7 leaves across USDC, native HYPE and kHYPE.
// RewardDistributorMerkleVector (test_MerkleVectorFromTs) proves every leaf against the root, so the backend's
// tree builder (todo 13, same pinned @openzeppelin/merkle-tree) and the contract agree.
// Run from app/: bun run scripts/gen-reward-vector.ts

import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { StandardMerkleTree } from '@openzeppelin/merkle-tree';

const USDC = '0xb47c4C8F73F009CC0C0d3f92B388d13E293F0B65';
const NATIVE = '0x0000000000000000000000000000000000000000';
const KHYPE = '0x248888d396a546a69a188f3deb476964e581e9d0';

const entries: [string, string, string][] = [
  ['0x1111111111111111111111111111111111111111', USDC, '1250000'],
  ['0x1111111111111111111111111111111111111111', NATIVE, '20000000000000000'],
  ['0x2222222222222222222222222222222222222222', USDC, '42'],
  ['0x2222222222222222222222222222222222222222', KHYPE, '15000000000000000'],
  ['0x3333333333333333333333333333333333333333', NATIVE, '1'],
  ['0x3333333333333333333333333333333333333333', KHYPE, '987654321000000000'],
  ['0x4444444444444444444444444444444444444444', USDC, '1500000000'],
];

const tree = StandardMerkleTree.of(entries, ['address', 'address', 'uint256']);

const totals: Record<string, bigint> = { [USDC]: 0n, [NATIVE]: 0n, [KHYPE]: 0n };
for (const [, asset, amount] of entries) totals[asset] = (totals[asset] ?? 0n) + BigInt(amount);

const leaves = entries.map((e) => ({
  account: e[0],
  asset: e[1],
  amount: e[2],
  leaf: tree.leafHash(e),
  proof: tree.getProof(tree.leafLookup(e)),
}));

// One line per leaf, each carrying the public guard's `// not-a-key` marker: every 32-byte value in this file is a
// public Merkle hash, never a key.
const NOTE = '// not-a-key (public Merkle hashes)';
const j = (v: unknown) => JSON.stringify(v);
const assets = [USDC, NATIVE, KHYPE];
const lines = [
  '{',
  `  "types": ${j(['address', 'address', 'uint256'])},`,
  `  "root": ${j(tree.root)}, "rootNote": ${j(NOTE)},`,
  `  "assets": ${j(assets)},`,
  `  "totals": ${j(assets.map((a) => (totals[a] ?? 0n).toString()))},`,
  '  "leaves": [',
  leaves.map((l) => `    ${j({ ...l, note: NOTE })}`).join(',\n'),
  '  ]',
  '}',
];
const file = join(import.meta.dir, '..', '..', 'contracts', 'test', 'fixtures', 'reward-vector.json');
writeFileSync(file, `${lines.join('\n')}\n`);
console.log('root', tree.root, 'leaves', leaves.length);
