import { afterAll, afterEach, beforeAll, beforeEach, expect, test } from 'bun:test';
import { setupTestDb, type TestDb } from '../../../test/db-setup';
import { call, data, signIn, testApp } from '../../api/testing';
import { epochs, rewardLeaves } from '../../db/schema';
import { closeRedis } from '../../lib/redis';
import { resetRewardSettings, rewardSettings } from './tiers';

let t: TestDb;
const app = testApp();
beforeAll(async () => {
  t = await setupTestDb();
});
beforeEach(async () => {
  await t.reset();
});
afterEach(resetRewardSettings);
afterAll(async () => {
  await t.close();
  await closeRedis();
});

test('rewards routes: authed, menu, setMix, preview, history', async () => {
  expect((await call(app, 'rewards.menu', undefined, { type: 'query' })).status).toBe(401);
  expect((await call(app, 'rewards.setMix', { mix: { USDC: 100 } })).status).toBe(401);
  const u = await signIn(t.db);
  const menu = data<Array<{ asset: string; offered: boolean }>>(
    await call(app, 'rewards.menu', undefined, { type: 'query', cookie: u.cookie }),
  );
  expect(menu.find((m) => m.asset === 'HYPE')?.offered).toBe(true);
  expect(menu.filter((m) => !m.offered).length).toBeGreaterThan(1);

  rewardSettings.launchEpochStart = new Date(Date.now() - 30 * 3_600_000).toISOString();
  const ok = await call(app, 'rewards.setMix', { mix: { HYPE: 30, USDC: 70 } }, { cookie: u.cookie });
  expect(ok.status).toBe(200);
  expect(data(ok)).toEqual({ mix: { HYPE: 30, USDC: 70 }, appliesFromEpoch: 2 });
  const bad = await call(app, 'rewards.setMix', { mix: { NVDAon: 100 } }, { cookie: u.cookie });
  expect(bad.status).toBe(400);
  const three = await call(
    app,
    'rewards.setMix',
    { mix: { HYPE: 30, kHYPE: 30, USDC: 40 } },
    { cookie: u.cookie },
  );
  expect(three.status).toBe(400); // tier 0: two slots

  const prev = data<{ epoch: number; owedMicros: string; byRoute: Record<string, string> }>(
    await call(app, 'rewards.preview', undefined, { type: 'query', cookie: u.cookie }),
  );
  expect(prev.epoch).toBe(2);
  expect(prev.owedMicros).toBe('0');

  await t.db.insert(epochs).values({ epoch: 1, status: 'published', scale: '630000000000000000' });
  await t.db.insert(rewardLeaves).values({
    epoch: 1,
    accountId: u.accountId as string,
    route: 'elysium:USDC',
    usd: '1500000',
    units: '1500000',
    status: 'posted',
  });
  const hist = data<Array<{ epoch: number; usdMicros: string; scaled: boolean }>>(
    await call(app, 'rewards.history', undefined, { type: 'query', cookie: u.cookie }),
  );
  expect(hist).toEqual([expect.objectContaining({ epoch: 1, usdMicros: '1500000', scaled: true })]);
});
