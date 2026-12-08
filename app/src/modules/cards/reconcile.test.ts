import { afterAll, beforeAll, beforeEach, expect, test } from 'bun:test';
import { eq } from 'drizzle-orm';
import { setupTestDb, type TestDb } from '../../../test/db-setup';
import { cardBalances, cardTxns } from '../../db/schema';
import { closeRedis } from '../../lib/redis';
import { type CardAdapter, mockAdapter, mockSpend, setAdapter } from './adapter';
import { syncPass } from './reconcile';
import { cardSettings } from './settings';
import { clearCardKeys, resetCardSettings, seedCard } from './testkit';

let t: TestDb;
beforeAll(async () => {
  t = await setupTestDb();
});
beforeEach(async () => {
  await t.reset();
  await clearCardKeys();
  resetCardSettings();
});
afterAll(async () => {
  setAdapter(undefined);
  resetCardSettings();
  await t.close();
  await closeRedis();
});

test('sync quota respected', async () => {
  expect(cardSettings.syncMaxPerPass).toBe(50);
  const seeded: string[] = [];
  for (let i = 0; i < 60; i++) {
    const { providerCardId } = await mockAdapter.createCard('a', `sync-${i}`);
    const s = await seedCard(t.db, { providerCardId });
    seeded.push(s.card.id);
  }
  const first = seeded[0] as string;
  const [firstRow] = await t.db
    .select()
    .from((await import('../../db/schema')).cards)
    .where(eq((await import('../../db/schema')).cards.id, first));
  await mockSpend(firstRow?.providerCardId as string, 4_500_000n);
  const calls: string[] = [];
  const counting: CardAdapter = {
    ...mockAdapter,
    transactions: (id, offset) => {
      calls.push(id);
      return mockAdapter.transactions(id, offset);
    },
  };
  setAdapter(counting);
  expect(await syncPass()).toEqual({ synced: 50, skipped: 0 });
  expect(calls).toHaveLength(50);
  expect(await syncPass()).toEqual({ synced: 50, skipped: 0 });
  expect(calls).toHaveLength(100);
  // every card reached within two passes
  expect(new Set(calls).size).toBe(60);
  const txns = await t.db.select().from(cardTxns).where(eq(cardTxns.cardId, first));
  expect(txns).toHaveLength(1);
  expect(txns[0]?.amount).toBe('-4500000');
  expect(txns[0]?.mcc).toBe('5814');
  // a re-pull never duplicates
  setAdapter(undefined);
  await syncPass();
  await syncPass();
  expect(await t.db.select().from(cardTxns)).toHaveLength(1);
  expect((await t.db.select().from(cardBalances)).length).toBeGreaterThanOrEqual(60);
});
