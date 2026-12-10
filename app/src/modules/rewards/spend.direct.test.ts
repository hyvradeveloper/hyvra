import { afterAll, beforeAll, beforeEach, expect, test } from 'bun:test';
import { setupTestDb, type TestDb } from '../../../test/db-setup';
import { cardBalances, cardPayments } from '../../db/schema';
import { closeRedis } from '../../lib/redis';
import { seedCard } from '../cards/testkit';
import { cardSpend } from './spend';
import type { EpochWindow } from './types';

// Issue fee step 11: a manual top-up is a direct card payment (card_payments), not an escrow order. The spent-reload
// fallback (no card feed) counts a completed direct top-up as money loaded: the on-card amount, at its done time.

let t: TestDb;
const W: EpochWindow = {
  epoch: 1,
  start: new Date('2026-12-14T00:00:00Z'),
  end: new Date('2026-12-15T00:00:00Z'),
};
const at = (min: number) => new Date(W.start.getTime() + min * 60_000);
beforeAll(async () => {
  t = await setupTestDb();
});
beforeEach(async () => {
  await t.reset();
});
afterAll(async () => {
  await t.close();
  await closeRedis();
});

test('a completed direct top-up feeds the spent-reload fallback', async () => {
  const { accountId, card } = await seedCard(t.db);
  await t.db.insert(cardBalances).values([
    { cardId: card.id, at: at(30), balance: '0' },
    { cardId: card.id, at: at(600), balance: '40000000' },
  ]);
  let n = 0;
  const topup = (status: string, onCard: string, doneAt: Date | null) =>
    t.db.insert(cardPayments).values({
      accountId,
      cardId: card.id,
      kind: 'topup',
      status,
      amount: '103000000',
      onCardAmount: onCard,
      network: 'tron',
      paymentId: `pay_s${++n}`,
      payAddress: 'TKzxdSv2FZKQrEqkKVgp5DcwEXBEKMg2Ax',
      payAmount: '103',
      invoiceExpiresAt: at(0),
      doneAt,
    });
  // done at 60 min: 100 USD on the card, 40 left at the end of the window -> 60 spent
  await topup('done', '100000000', at(60));
  // refunded and expired moved nothing onto the card; a done one outside the window does not count here
  await topup('refunded', '500000000', at(90));
  await topup('expired', '500000000', at(95));
  await topup('done', '500000000', new Date(W.end.getTime() + 60_000));
  expect(await cardSpend(card.id, W, t.db)).toEqual({ micros: 60_000_000n, method: 'spent_reload' });
});
