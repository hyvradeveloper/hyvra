/**
 * Todo 23 R9: the leaves export proves every leaf against the on-chain root before writing anything; a tampered leaf
 * (a DB row changed after the root was posted) is refused and no file is written. The on-chain read is a stub here
 * returning the root that was posted; the real RPC reader is rpcReadRoot (RewardDistributor.epochs).
 *   TEST_DATABASE_URL=postgres://localhost/<db> bun test ./scripts/shutdown/export-leaves.int.test.ts   (from app/)
 */
import { afterAll, beforeEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Address, Hex } from 'viem';
import { epochFiles, epochs } from '../../src/db/schema';
import { buildRewardTree, rewardLeafHash } from '../../src/shared/merkle';
import { setupTestDb } from '../../test/db-setup';
import { buildExport, ExportRefused, processProof, type ReadRoot, writeExport } from './export-leaves';

const t = await setupTestDb();
afterAll(() => t.close());
beforeEach(() => t.reset());

const DIST = '0x00000000000000000000000000000000000d1570' as Address;
const USDC = '0xb47c4c8f73f009cc0c0d3f92b388d13e293f0b65';
const acct = (n: number) => `0x${n.toString(16).padStart(40, '0')}` as Address;
const leaves = [
  { account: acct(1), route: 'elysium:USDC', asset: USDC, usdMicros: '500000', units: '500000' },
  { account: acct(2), route: 'elysium:USDC', asset: USDC, usdMicros: '625000', units: '625000' },
  {
    account: acct(3),
    route: 'elysium:HYPE',
    asset: '0x0000000000000000000000000000000000000000',
    usdMicros: '750000',
    units: '12345',
  },
  { account: acct(4), route: 'hypercore:USDC', asset: null, usdMicros: '1000000', units: '1000000' },
];
const rows = leaves
  .filter((l) => l.asset)
  .map((l) => ({ account: l.account, asset: l.asset as Address, amount: BigInt(l.units) }));
const ROOT = buildRewardTree(rows).root as Hex;

async function seed(epoch: number, body: unknown) {
  await t.db.insert(epochs).values({ epoch, status: 'published' });
  await t.db.insert(epochFiles).values({ epoch, sha256: 'x', body });
}
const file = (ls = leaves, chainEpoch: number | null = 1) => ({
  leaves: ls,
  onchain: { distributor: DIST, chainEpoch, root: ROOT, postTx: null, totals: [] },
});
const onchain: ReadRoot = async (d, e) => {
  expect(d).toBe(DIST);
  expect(e).toBe(1);
  return { root: ROOT, vetoed: false };
};

describe('export-leaves', () => {
  test('writes every on-chain leaf with a proof that verifies against the chain root', async () => {
    await seed(1, file());
    await seed(2, file(leaves, null)); // nothing posted: skipped
    const list = await buildExport(onchain);
    expect(list).toHaveLength(1);
    expect(list[0]?.leaves).toHaveLength(3); // the HyperCore row is delivered, not claimed
    for (const l of list[0]?.leaves ?? [])
      expect(processProof(rewardLeafHash(l.account, l.asset, BigInt(l.amount)), l.proof)).toBe(ROOT);
    const dir = mkdtempSync(join(tmpdir(), 'leaves-'));
    const m = writeExport(dir, list);
    expect(m.epochs[0]).toMatchObject({ epoch: 1, chainEpoch: 1, root: ROOT, file: '1.json', leaves: 3 });
    expect(JSON.parse(readFileSync(join(dir, '1.json'), 'utf8')).root).toBe(ROOT);
  });

  test('a tampered leaf is refused and nothing is written', async () => {
    const tampered = leaves.map((l, i) => (i === 1 ? { ...l, units: '6250000' } : l));
    await seed(1, file(tampered));
    await expect(buildExport(onchain)).rejects.toBeInstanceOf(ExportRefused);
    await expect(buildExport(onchain)).rejects.toThrow('differs from the on-chain root');
  });

  test('a vetoed epoch is refused', async () => {
    await seed(1, file());
    await expect(buildExport(async () => ({ root: ROOT, vetoed: true }))).rejects.toThrow('vetoed');
  });
});
