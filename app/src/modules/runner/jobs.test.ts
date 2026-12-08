import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { setupTestDb, type TestDb } from '../../../test/db-setup';
import { ROUTE_AUTH } from '../../api/root';
import { call, ORIGIN, signIn, testApp } from '../../api/testing';
import { config } from '../../config';
import { kv } from '../../db/schema';
import { getRedis } from '../../lib/redis';
import { rewardSettings } from '../rewards/tiers';
import { runnerSettings, tick } from './jobs';
import { LOCK_KEY } from './run';
import { runnerDeps } from './steps';

let t: TestDb;
const saved = { ...runnerDeps };
const savedSettings = { ...runnerSettings };
const LAUNCH = '2026-12-11T15:00:00.000Z';
beforeAll(async () => {
  t = await setupTestDb();
  rewardSettings.launchEpochStart = LAUNCH;
});
beforeEach(async () => {
  await t.reset();
  await getRedis().del(LOCK_KEY);
  Object.assign(runnerSettings, savedSettings);
  // no step may run in these tests: the first chain read fails loudly
  Object.assign(runnerDeps, saved, {
    // indexer caught up (the gate has its own tests in indexer-gate.test.ts)
    indexerSynced: async () => ({ ok: true, last: 0, safe: 0, safeAt: null }),
    readPool: async () => {
      throw new Error('no chain in this test');
    },
    enqueue: async () => {},
  });
});
afterAll(async () => {
  Object.assign(runnerDeps, saved);
  Object.assign(runnerSettings, savedSettings);
  await t.close();
});

describe('runner jobs', () => {
  test('disabled by default, final run admin only', async () => {
    expect(config.REWARD_RUN_ENABLED).toBe(false);
    expect(runnerSettings.enabled).toBe(false);
    runnerSettings.launch = LAUNCH;
    expect(await tick(new Date('2026-12-13T16:00:00Z'))).toEqual({ started: null, advanced: [] });
    expect((await t.db.select().from(kv)).length).toBe(0);

    expect(ROUTE_AUTH['runner.finalRun']).toBe('admin');
    const app = testApp();
    const user = await signIn(t.db, { fresh: true });
    const r = await call(app, 'runner.finalRun', undefined, { cookie: user.cookie, origin: ORIGIN });
    expect(r.status).toBe(403);
    expect((await t.db.select().from(kv)).length).toBe(0);
  });

  test('enabled: no run before launch + 24 h, then the closed window starts', async () => {
    Object.assign(runnerSettings, { enabled: true, launch: LAUNCH });
    expect((await tick(new Date('2026-12-12T14:59:00Z'))).started).toBeNull();
    await expect(tick(new Date('2026-12-12T15:01:00Z'))).rejects.toThrow('no chain in this test');
    const rows = await t.db.select().from(kv);
    expect(rows.map((r) => r.key)).toEqual(['runner:run:1']);
  });
});
