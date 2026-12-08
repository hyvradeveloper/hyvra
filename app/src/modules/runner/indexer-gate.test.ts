import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { setupTestDb, type TestDb } from '../../../test/db-setup';
import { call, data, ORIGIN, signIn, testApp } from '../../api/testing';
import { config } from '../../config';
import { accounts, auditLog } from '../../db/schema';
import { closeQueues, getQueue } from '../../lib/queue';
import { getRedis } from '../../lib/redis';
import { settings as authSettings } from '../auth/constants';
import { writeCursor } from '../indexer/cursor';
import { computeCore, minTiers } from '../rewards/engine';
import { acct, addrOf, idOf } from '../rewards/testkit';
import { rewardSettings } from '../rewards/tiers';
import type { EngineResult, EpochWindow, Tier } from '../rewards/types';
import { INDEXER_BEHIND, indexerGate } from './indexer-gate';
import { runnerSettings, tick } from './jobs';
import { LOCK_KEY, loadState, runToEnd, STEPS, startRun } from './run';
import { runnerDeps, runnerJobId } from './steps';
import { fakeChain } from './testkit';

// BACKLOG 37: the runner computes only after the indexer has finalised a block at or after the window end.
let t: TestDb;
const saved = { ...runnerDeps };
const savedSettings = { ...runnerSettings };
const LAUNCH = '2026-12-11T15:00:00.000Z';
const END = new Date('2026-12-12T15:00:00.000Z'); // epoch 1 window end
const NOW = new Date('2026-12-12T15:30:00.000Z');
const C = config.INDEXER_CONFIRMATIONS;
const D = config.DEPLOY_BLOCK;
/** One block a second: block D+100 is stamped exactly at the window end, D+99 is the window's last block. */
const FIRST_OUT = D + 100;
const blockTime = async (n: number) => new Date(END.getTime() + (n - FIRST_OUT) * 1000);
const indexed = (last: number) => writeCursor(t.db, { last, recent: [] });

let seen: Map<string, Tier> | null;
function engine(w: EpochWindow, pool: bigint): EngineResult {
  const accts = Array.from({ length: 3 }, (_, i) => acct(i, 10_000_000n));
  return { window: w, ...computeCore(accts, new Map(), pool, 2_000_000_000n) };
}

beforeAll(async () => {
  t = await setupTestDb();
  rewardSettings.launchEpochStart = LAUNCH;
});
beforeEach(async () => {
  await t.reset();
  await getRedis().del(LOCK_KEY);
  Object.assign(runnerSettings, savedSettings);
  seen = null;
  // the real gate (saved.indexerSynced) over the test cursor; only the block-time RPC read is faked
  Object.assign(runnerDeps, saved, fakeChain().deps, {
    now: () => NOW,
    blockTime,
    indexerSynced: saved.indexerSynced,
    enqueue: async () => {},
    compute: async (w: EpochWindow, p: bigint) => {
      seen = await minTiers([addrOf(0)], w);
      return engine(w, p);
    },
  });
  for (let i = 0; i < 3; i++) await t.db.insert(accounts).values({ id: idOf(i), address: addrOf(i) });
});
afterAll(async () => {
  await closeQueues();
  Object.assign(runnerDeps, saved);
  Object.assign(runnerSettings, savedSettings);
  await t.close();
});

describe('indexer gate', () => {
  test('nothing indexed is behind', async () => {
    expect(await indexerGate(END, blockTime, t.db)).toMatchObject({ ok: false, safeAt: null });
  });

  test('the end block indexed but not yet confirmed is behind; confirmed is caught up', async () => {
    await indexed(FIRST_OUT + C - 1);
    expect((await indexerGate(END, blockTime, t.db)).ok).toBe(false);
    await indexed(FIRST_OUT + C);
    expect(await indexerGate(END, blockTime, t.db)).toEqual({
      ok: true,
      last: FIRST_OUT + C,
      safe: FIRST_OUT,
      safeAt: END.toISOString(),
    });
  });

  test('behind refuses: the tick records the run but computes nothing until the next tick after catch-up', async () => {
    Object.assign(runnerSettings, { enabled: true, launch: LAUNCH });
    await indexed(FIRST_OUT - 1 + C); // the window's last block is confirmed, but no block at the end yet
    expect(await tick(NOW)).toEqual({ started: 1, advanced: [1] });
    expect((await loadState(1))?.done).toEqual([]);
    expect(seen).toBeNull();
    await indexed(FIRST_OUT + C);
    expect(await tick(NOW)).toEqual({ started: null, advanced: [1] });
    expect((await loadState(1))?.done).toEqual([...STEPS]);
  });

  test('an unstake in the last block of the window is counted', async () => {
    const at = (ms: number) => new Date(ms).toISOString();
    await t.db.insert(auditLog).values({
      actor: 'indexer',
      action: 'staking.Staked',
      subject: addrOf(0),
      details: { tier: 3, at: at(END.getTime() - 2 * 86_400_000), block: D + 1, logIndex: 0 },
    });
    const epoch = (await startRun({ now: NOW })).epoch;
    // the indexer stopped before the window's last block: computing now would pay tier 3 for the whole epoch
    await indexed(FIRST_OUT - 2);
    const w = { epoch, start: new Date(END.getTime() - 86_400_000), end: END };
    expect((await minTiers([addrOf(0)], w)).get(addrOf(0).toLowerCase())).toBe(3);
    expect(await runToEnd(epoch)).toBeNull();
    expect(seen).toBeNull();
    // the indexer applies the unstake in block FIRST_OUT - 1 (one second before the end), then confirms past the end
    await t.db.insert(auditLog).values({
      actor: 'indexer',
      action: 'staking.UnstakeStarted',
      subject: addrOf(0),
      details: { tier: 0, at: at(END.getTime() - 1000), block: FIRST_OUT - 1, logIndex: 0 },
    });
    await indexed(FIRST_OUT + C);
    expect(await runToEnd(epoch)).toBe('hypercore_handed_off');
    expect(seen?.get(addrOf(0).toLowerCase())).toBe(0);
  });

  test('admin finalRun gets the same check: recorded, reported as indexer_behind, not computed', async () => {
    const app = testApp();
    const addr = '0x00000000000000000000000000000000000ad37a';
    const savedAdmins = authSettings.adminAddresses;
    authSettings.adminAddresses = [addr];
    const admin = await signIn(t.db, { kind: 'admin', address: addr, fresh: true });
    const r = await call(app, 'runner.finalRun', undefined, { cookie: admin.cookie, origin: ORIGIN }).finally(
      () => {
        authSettings.adminAddresses = savedAdmins;
      },
    );
    expect(r.status).toBe(200);
    const out = data<{ epoch: number; waiting: string | null }>(r);
    expect(out.waiting).toBe(INDEXER_BEHIND);
    expect(await runToEnd(out.epoch)).toBeNull();
    expect((await loadState(out.epoch))?.done).toEqual([]);
  });

  test('BACKLOG 58: finalRun with the real BullMQ enqueue returns 200 and queues one runner:tick', async () => {
    runnerDeps.enqueue = saved.enqueue;
    const app = testApp();
    const addr = '0x00000000000000000000000000000000000ad37b';
    const savedAdmins = authSettings.adminAddresses;
    authSettings.adminAddresses = [addr];
    const admin = await signIn(t.db, { kind: 'admin', address: addr, fresh: true });
    const r = await call(app, 'runner.finalRun', undefined, { cookie: admin.cookie, origin: ORIGIN }).finally(
      () => {
        authSettings.adminAddresses = savedAdmins;
      },
    );
    expect(r.status).toBe(200);
    const { epoch } = data<{ epoch: number }>(r);
    const job = await getQueue('money').getJob(runnerJobId('runner:tick', { epoch }));
    expect(job?.name).toBe('runner:tick');
    expect(job?.data).toEqual({ epoch });
    await job?.remove();
  });
});
