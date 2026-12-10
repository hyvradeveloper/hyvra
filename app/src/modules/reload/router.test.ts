import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { setupTestDb, type TestDb } from '../../../test/db-setup';
import { call, signIn, testApp } from '../../api/testing';
import { reloadOrders } from '../../db/schema';
import { closeRedis } from '../../lib/redis';
import { clearCardKeys, fakeEscrow, resetCardSettings, seedCard } from '../cards/testkit';
import { setEscrow } from './escrow';

// Issue fee design 5 and step 10: a manual top-up is paid directly from the account (card.topup); the escrow build
// route answers that notice. buildReload itself and its tests stay (auto-reload and old orders).

let t: TestDb;
const app = testApp();
let f: ReturnType<typeof fakeEscrow>;
beforeAll(async () => {
  t = await setupTestDb();
});
beforeEach(async () => {
  await t.reset();
  await clearCardKeys();
  resetCardSettings();
  f = fakeEscrow();
  setEscrow(f.e);
});
afterAll(async () => {
  setEscrow(undefined);
  resetCardSettings();
  await t.close();
  await closeRedis();
});

describe('reload router', () => {
  test('manual build answers the direct notice', async () => {
    const user = await signIn(t.db);
    const { card } = await seedCard(t.db, { accountId: user.accountId as string });
    const r = await call(
      app,
      'reload.build',
      { cardId: card.id, amount: '20000000' },
      { cookie: user.cookie },
    );
    expect(r.status).toBe(409);
    expect(JSON.stringify(r.body)).toContain('Top-ups are paid directly from your account.');
    // nothing was built or opened
    expect(f.state.orders.size).toBe(0);
    expect(await t.db.select().from(reloadOrders)).toHaveLength(0);
  });
});
