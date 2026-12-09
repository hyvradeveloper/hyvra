import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { setupTestDb, type TestDb } from '../../../test/db-setup';
import { cardOperations, cards } from '../../db/schema';
import type { AppError } from '../../lib/errors';
import { closeRedis } from '../../lib/redis';
import { fillerDeps, fillOne } from '../reload/filler';
import { adapter, izipayAdapter, mockAdapter, mockControl } from './adapter';
import { createCard } from './service';
import { cardRefOf, cardSettings } from './settings';
import { clearCardKeys, fakeEscrow, resetCardSettings, seedCard } from './testkit';

let t: TestDb;
const savedFiller = { ...fillerDeps };
beforeAll(async () => {
  t = await setupTestDb();
});
beforeEach(async () => {
  await t.reset();
  await clearCardKeys();
  resetCardSettings();
});
afterAll(async () => {
  resetCardSettings();
  Object.assign(fillerDeps, savedFiller);
  await t.close();
  await closeRedis();
});

describe('card adapter', () => {
  test('live writes off refuses before fetch', async () => {
    const fetched: string[] = [];
    Object.assign(cardSettings, {
      mode: 'live',
      liveWrites: false,
      apiKey: 'izpk_live_test',
      apiSecret: 'secret',
      baseUrl: 'https://izipay.me/api/v1',
      fetch: async (url: string) => {
        fetched.push(url);
        return new Response('{}', { status: 500 });
      },
    });
    expect(adapter()).toBe(izipayAdapter);
    const code = async (p: Promise<unknown>) => ((await p.catch((e) => e)) as AppError).code;
    expect(await code(izipayAdapter.createCard('acct', 'key'))).toBe('LIVE_WRITES_DISABLED');
    expect(await code(izipayAdapter.reloadCard('card_1', 1_000_000n, 'key'))).toBe('LIVE_WRITES_DISABLED');
    // the card.create service path refuses before any I/O too
    const fresh = await seedCard(t.db);
    await t.db.delete(cards);
    expect(await code(createCard(fresh.accountId))).toBe('LIVE_WRITES_DISABLED');
    // the filler skips the order (it refunds at its deadline) without calling the supplier
    const f = fakeEscrow();
    Object.assign(fillerDeps, { escrow: () => f.e });
    const s = await seedCard(t.db, { providerCardId: 'card_live_1' });
    const id = f.open(s.address, cardRefOf('card_live_1'), 10_000_000n);
    expect(await fillOne(id)).toBe('skipped');
    const [op] = await t.db.select().from(cardOperations);
    expect(op?.error).toBe('live_writes_off');
    expect(fetched).toEqual([]);
  });

  test('mock mode is the default and reloads are idempotent on the key', async () => {
    expect(adapter()).toBe(mockAdapter);
    const c = await mockAdapter.createCard('a', 'k1');
    expect(await mockAdapter.createCard('a', 'k1')).toEqual(c);
    const r1 = await mockAdapter.reloadCard(c.providerCardId, 3_000_000n, 'order-1');
    const r2 = await mockAdapter.reloadCard(c.providerCardId, 3_000_000n, 'order-1');
    expect(r2).toEqual(r1);
    expect(mockControl.credits).toBe(1);
    // BACKLOG 108/111: the card gets the amount less izipay 2.5% and the trc20 $2 network fee (3 - 0.075 - 2)
    expect((await mockAdapter.getCardBalance(c.providerCardId)).balanceMicros).toBe(930_000n);
    expect(await mockAdapter.reloadStatus(r1.providerRef)).toBe('credited');
    expect(await mockAdapter.reloadStatus('mt_unknown')).toBe('unknown');
    const txns = await mockAdapter.transactions(c.providerCardId, 0);
    expect(txns).toHaveLength(1);
    expect(txns[0]?.direction).toBe('credit');
  });
});
