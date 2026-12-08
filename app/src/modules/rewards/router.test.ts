import { afterAll, afterEach, beforeAll, beforeEach, expect, test } from 'bun:test';
import { setupTestDb, type TestDb } from '../../../test/db-setup';
import { call, data, signIn, testApp } from '../../api/testing';
import { cardBalances, cards, cardTxns, epochs, hyperLinks, rewardLeaves } from '../../db/schema';
import { closeRedis } from '../../lib/redis';
import { openEpoch, windowFor } from './engine';
import { storeMix } from './mix';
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

// BACKLOG 40: the preview matches what compute and delivery do when the HyperCore route is off.
test('rewards.preview moves a saved Hyperliquid share to USDC with the route off, keeps it with the route on', async () => {
  const launch = new Date(Date.now() - 30 * 3_600_000);
  rewardSettings.launchEpochStart = launch.toISOString();
  const u = await signIn(t.db);
  const id = u.accountId as string;
  const w = windowFor(Math.max(1, openEpoch(new Date())));
  const [c] = await t.db
    .insert(cards)
    .values({ accountId: id, provider: 'mock', status: 'issued' })
    .returning();
  const card = (c as { id: string }).id;
  for (let h = 1; h <= 24; h++)
    await t.db
      .insert(cardBalances)
      .values({ cardId: card, at: new Date(w.start.getTime() + h * 3_600_000), balance: '0' });
  await t.db.insert(cardTxns).values({
    id: 'pv1',
    cardId: card,
    at: new Date(w.start.getTime() + 600_000),
    amount: '-100000000',
    currency: 'USD',
    mcc: '5411',
    status: 'completed',
  });
  await t.db
    .insert(hyperLinks)
    .values({ accountId: id, hyperAddress: '0x00000000000000000000000000000000000000d4', linkedAt: w.start });
  await storeMix(id, { USDC: 40, USDC_HL: 60 }, w.start);
  const preview = async () =>
    data<{ owedMicros: string; byRoute: Record<string, string> }>(
      await call(app, 'rewards.preview', undefined, { type: 'query', cookie: u.cookie }),
    );
  rewardSettings.hypercoreRoute = false;
  const off = await preview();
  expect(off.owedMicros).toBe('1000000');
  expect(off.byRoute['hypercore:USDC']).toBe('0');
  expect(off.byRoute['elysium:USDC']).toBe('1000000');
  rewardSettings.hypercoreRoute = true;
  const on = await preview();
  expect(on.byRoute['hypercore:USDC']).toBe('600000');
  expect(on.byRoute['elysium:USDC']).toBe('400000');
});

test('BACKLOG 71.8: rewards.getMix returns the saved mix for the session account only', async () => {
  expect((await call(app, 'rewards.getMix', undefined, { type: 'query' })).status).toBe(401);
  const u = await signIn(t.db);
  const other = await signIn(t.db);
  const get = async (cookie: string) =>
    data(await call(app, 'rewards.getMix', undefined, { type: 'query', cookie }));
  expect(await get(u.cookie)).toEqual({ mix: { USDC: 100 }, saved: false, slots: 2 });
  expect(
    (await call(app, 'rewards.setMix', { mix: { HYPE: 50, USDC: 50 } }, { cookie: u.cookie })).status,
  ).toBe(200);
  expect(await get(u.cookie)).toEqual({ mix: { HYPE: 50, USDC: 50 }, saved: true, slots: 2 });
  // a later save replaces it; another account still sees the default
  expect((await call(app, 'rewards.setMix', { mix: { kHYPE: 100 } }, { cookie: u.cookie })).status).toBe(200);
  expect(((await get(u.cookie)) as { mix: unknown }).mix).toEqual({ kHYPE: 100 });
  expect(await get(other.cookie)).toEqual({ mix: { USDC: 100 }, saved: false, slots: 2 });
});
