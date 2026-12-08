// R4 / BACKLOG 42: the inflow screen covers the last 24 h by block TIMESTAMP, read from the indexer's usdc_inflows.
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { eq } from 'drizzle-orm';
import { type Address, erc20Abi } from 'viem';
import { setupTestDb, type TestDb } from '../../../test/db-setup';
import { config } from '../../config';
import { accounts, riskEvents, usdcInflows } from '../../db/schema';
import { closeRedis, getRedis } from '../../lib/redis';
import { runOnce } from '../indexer/indexer';
import { mockChain, rawLog } from '../indexer/testkit';
import { allowReload, riskDeps } from './index';
import { ensureSanctionsLoaded, snapshotDeps } from './sanctions';
import { makeAccount } from './testkit';

let t: TestDb;
beforeAll(async () => {
  t = await setupTestDb();
  await ensureSanctionsLoaded();
});
beforeEach(async () => {
  await t.reset();
});
afterAll(async () => {
  await t.close();
  await closeRedis();
});

const USDC = '0xb47c4C8F73F009CC0C0d3f92B388d13E293F0B65' as Address;
const SDN = snapshotDeps.snapshot().addresses[0] as string as Address;
const HOUR = 3_600_000;

/** Indexes one SDN transfer into `to`, in a block whose timestamp is `agoMs` before now. */
async function indexTransferAgo(to: Address, agoMs: number) {
  const nowS = Math.floor(Date.now() / 1000);
  const chain = mockChain({ timestamp: (n) => BigInt(nowS - Math.floor(agoMs / 1000) + n - 5) });
  chain.state.head = 8;
  chain.state.logs.push(
    rawLog({
      address: USDC,
      abi: erc20Abi as never,
      eventName: 'Transfer',
      args: { from: SDN, to, value: 1_000_000n },
      block: 5,
      logIndex: 0,
      blockHash: chain.state.hashOf(5),
    }),
  );
  await runOnce({
    client: chain.client,
    db: t.db,
    redis: getRedis(),
    contracts: {},
    addresses: [],
    chainId: config.CHAIN_ID,
    deployBlock: 1,
    confirmations: 2,
    logChunk: 2000,
    tokens: { usdc: USDC, khype: '0x248888d396a546a69a188f3deb476964e581e9d0' },
    sleep: async () => {},
  });
  expect(await t.db.select().from(usdcInflows)).toHaveLength(1);
}

describe('inflow screening window', () => {
  test('a transfer 23 h ago is screened', async () => {
    const a = await makeAccount(t.db, 11);
    await indexTransferAgo(a.address as Address, 23 * HOUR);
    expect((await riskDeps.inflowSources(a.address as Address)).map((x) => x.toLowerCase())).toEqual([
      SDN.toLowerCase(),
    ]);
    expect(await allowReload(a.id, 10_000_000n)).toEqual({ ok: false, reason: 'sanctioned' });
    const [hit] = await t.db.select().from(riskEvents).where(eq(riskEvents.kind, 'screening_hit'));
    expect(hit?.detail).toMatchObject({ where: 'reload:inflow' });
    expect((await t.db.select().from(accounts).where(eq(accounts.id, a.id)))[0]?.frozen).toBe(true);
  });

  test('a transfer 25 h ago is not', async () => {
    const a = await makeAccount(t.db, 12);
    await indexTransferAgo(a.address as Address, 25 * HOUR);
    expect(await riskDeps.inflowSources(a.address as Address)).toEqual([]);
    expect(await allowReload(a.id, 10_000_000n)).toEqual({ ok: true });
  });
});
