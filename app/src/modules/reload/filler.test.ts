import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { eq } from 'drizzle-orm';
import { setupTestDb, type TestDb } from '../../../test/db-setup';
import { cardOperations, reloadOrders, riskEvents } from '../../db/schema';
import { alertSettings } from '../../lib/alerts';
import { closeRedis, getRedis } from '../../lib/redis';
import { mockAdapter, mockControl, mockSettle, setAdapter } from '../cards/adapter';
import { cardSettings } from '../cards/settings';
import { clearCardKeys, fakeEscrow, resetCardSettings, seedCard } from '../cards/testkit';
import { fillerDeps, fillOne, fillPass, lateCreditPass } from './filler';

let t: TestDb;
let f: ReturnType<typeof fakeEscrow>;
const saved = { ...fillerDeps };

beforeAll(async () => {
  t = await setupTestDb();
});
beforeEach(async () => {
  await t.reset();
  await clearCardKeys();
  resetCardSettings();
  f = fakeEscrow();
  Object.assign(fillerDeps, saved, { escrow: () => f.e, pollMs: 0, sleep: async () => {} });
});
afterAll(async () => {
  Object.assign(fillerDeps, saved);
  await t.close();
  await closeRedis();
});

async function cardWithOrder(amount = 20_000_000n) {
  const s = await seedCard(t.db);
  await mockAdapter.createCard(s.accountId, `k-${s.card.id}`);
  // the mock card id comes from the key: rebind the row to it
  const { providerCardId } = await mockAdapter.createCard(s.accountId, `k-${s.card.id}`);
  const { cardRefOf } = await import('../cards/settings');
  const { cards } = await import('../../db/schema');
  await t.db
    .update(cards)
    .set({ providerCardId, cardRef: cardRefOf(providerCardId) })
    .where(eq(cards.id, s.card.id));
  const id = f.open(s.address, cardRefOf(providerCardId), amount);
  return { ...s, providerCardId, id };
}

describe('filler', () => {
  test('fills a credited order once', async () => {
    const { id, providerCardId } = await cardWithOrder();
    expect(await fillOne(id)).toBe('filled');
    expect(f.state.fills).toEqual([id]);
    expect((await mockAdapter.getCardBalance(providerCardId)).balanceMicros).toBe(17_500_000n); // 20 less izipay 2.5% (0.50) and the trc20 network fee (2.00)
  });

  test('too_late path does nothing', async () => {
    const { id } = await cardWithOrder();
    // 599 s left (< FILL_MIN_REMAINING_SEC 600): no supplier call, no fill
    f.state.now += 900n - 599n;
    expect(await fillOne(id)).toBe('too_late');
    // after the deadline: still nothing
    f.state.now += 1_000n;
    expect(await fillOne(id)).toBe('too_late');
    expect(f.state.fills).toEqual([]);
    expect(mockControl.credits).toBe(0);
    expect(await t.db.select().from(cardOperations)).toHaveLength(0);
  });

  test('crash after credit resumes with one credit and one fill', async () => {
    const { id } = await cardWithOrder();
    f.state.failFill = 1;
    await expect(fillOne(id)).rejects.toThrow('crash before fill');
    expect(mockControl.credits).toBe(1);
    // resume (even with less than the start window left, the credit is already made)
    f.state.now += 400n;
    expect(await fillOne(id)).toBe('filled');
    expect(await fillOne(id)).toBe('filled');
    await fillPass();
    expect(mockControl.credits).toBe(1);
    expect(f.state.fills).toEqual([id]);
  });

  test('money re-review (4): rows left pending for good cannot hide a newer late credit (rotating window)', async () => {
    await getRedis().del('reload:latecredit:cursor');
    const { id, accountId } = await cardWithOrder();
    // 120 older reload ops that stay pending for good (paid, outcome unknown), written ahead of the real one
    await t.db.insert(cardOperations).values(
      Array.from({ length: 120 }, () => ({
        accountId,
        kind: 'reload',
        status: 'pending',
        providerTxnId: null,
      })),
    );
    mockControl.nextReloadState = 'pending';
    fillerDeps.sleep = async () => {
      f.state.now += 100n;
    };
    expect(await fillOne(id)).toBe('not_credited');
    f.state.now += 1_000n;
    await f.e.refund(id);
    const [op] = await t.db.select().from(cardOperations).where(eq(cardOperations.reloadOrderId, id));
    await mockSettle(op?.providerTxnId as string, 'credited');
    let losses = 0;
    // 121 rows in windows of 100: every row is seen within two passes
    for (let i = 0; i < 2; i++) losses += (await lateCreditPass()).losses;
    expect(losses).toBe(1);
    expect(fillerDeps.lateCreditBatch).toBe(100);
  });

  test('rejected credit does not fill', async () => {
    const { id } = await cardWithOrder();
    mockControl.nextReloadState = 'rejected';
    expect(await fillOne(id)).toBe('not_credited');
    expect(f.state.fills).toEqual([]);
  });

  test('late credit recorded as float loss', async () => {
    const sent: string[] = [];
    const savedAlert = { ...alertSettings };
    alertSettings.url = 'http://alerts.invalid/hook';
    alertSettings.fetch = async (_u, init) => {
      sent.push(String(init.body));
      return new Response('ok');
    };
    try {
      const { id } = await cardWithOrder();
      mockControl.nextReloadState = 'pending';
      // the poll moves the chain clock on until deadline - 120 s
      let polls = 0;
      fillerDeps.sleep = async () => {
        polls++;
        f.state.now += 100n;
      };
      expect(await fillOne(id)).toBe('not_credited');
      expect(polls).toBeGreaterThan(0);
      // deadline passes, the refund keeper refunds, then the supplier credits
      f.state.now += 1_000n;
      await f.e.refund(id);
      const [op] = await t.db.select().from(cardOperations);
      await mockSettle(op?.providerTxnId as string, 'credited');
      const before = { fills: [...f.state.fills], refunds: [...f.state.refunds] };
      expect((await lateCreditPass()).losses).toBe(1);
      const risks = await t.db.select().from(riskEvents);
      expect(risks.map((r) => r.kind)).toEqual(['float_loss']);
      expect((risks[0] as { detail: { amount: string } }).detail.amount).toBe('20000000');
      expect(sent.join()).toContain('after it refunded');
      // nothing else touched; a second pass does not record it twice
      expect({ fills: f.state.fills, refunds: f.state.refunds }).toEqual(before);
      expect((await lateCreditPass()).losses).toBe(0);
    } finally {
      Object.assign(alertSettings, savedAlert);
    }
  });

  test('BACKLOG 108: izipay fee lines equal to the quote raise nothing; a different answer alerts critical', async () => {
    const sent: string[] = [];
    const savedAlert = { ...alertSettings };
    alertSettings.url = 'http://alerts.invalid/hook';
    alertSettings.fetch = async (_u, init) => {
      sent.push(String(init.body));
      return new Response('ok');
    };
    await getRedis().del('alert:reload:supplier-fee-mismatch');
    try {
      const a = await cardWithOrder(20_000_000n);
      expect(await fillOne(a.id)).toBe('filled');
      expect(sent.filter((b) => b.includes('fee differs from the quote'))).toHaveLength(0);
      // izipay answers a different amount_on_card than the quote showed
      setAdapter({
        ...mockAdapter,
        async reloadCard(id, amount, key) {
          const r = await mockAdapter.reloadCard(id, amount, key);
          return {
            ...r,
            supplier: {
              feeBps: 350,
              feeMicros: 700_000n,
              networkFeeMicros: 100_000n,
              onCardMicros: 19_200_000n,
            },
          };
        },
      });
      const b = await cardWithOrder(20_000_000n);
      expect(await fillOne(b.id)).toBe('filled');
      expect(sent.filter((x) => x.includes('fee differs from the quote'))).toHaveLength(1);
    } finally {
      setAdapter(undefined);
      Object.assign(alertSettings, savedAlert);
    }
  });

  test('malformed order first, others fill', async () => {
    // order 1: a cardRef no card has
    const bad = f.open('0x00000000000000000000000000000000000000b1', `0x${'11'.repeat(32)}`, 5_000_000n);
    const a = await cardWithOrder(7_000_000n);
    const b = await cardWithOrder(9_000_000n);
    // the indexer lags: only order 1 is in the index, the rest come from the escrow scan
    await t.db.insert(reloadOrders).values({
      id: bad,
      accountId: a.accountId,
      amount: '5000000',
      fee: '25000',
      status: 'open',
      deadline: new Date(),
    });
    const r = await fillPass();
    expect(r).toEqual({ filled: 2, skipped: 1 });
    expect([...f.state.fills].sort()).toEqual([a.id, b.id]);
  });

  test('frozen card is skipped and refunds', async () => {
    const { id, card } = await cardWithOrder();
    const { cards } = await import('../../db/schema');
    await t.db.update(cards).set({ status: 'frozen' }).where(eq(cards.id, card.id));
    expect(await fillOne(id)).toBe('skipped');
    expect(mockControl.credits).toBe(0);
    const [op] = await t.db.select().from(cardOperations);
    expect(op?.error).toBe('frozen');
  });

  test('a sandbox izipay key in production is skipped before any supplier call and refunds (F4, F26)', async () => {
    const { id } = await cardWithOrder();
    Object.assign(cardSettings, {
      mode: 'live',
      liveWrites: true,
      apiKey: 'izpk_test_x',
      nodeEnv: 'production',
    });
    expect(await fillOne(id)).toBe('skipped');
    expect(mockControl.credits).toBe(0);
    expect(f.state.fills).toEqual([]);
    const [op] = await t.db.select().from(cardOperations);
    expect(op?.error).toBe('sandbox_in_production');
  });
});

test('F3 wiring: the filler pay window comes from FILL_MIN_PAY_REMAINING_SEC', async () => {
  const { config } = await import('../../config');
  expect(saved.minPaySec).toBe(BigInt(config.FILL_MIN_PAY_REMAINING_SEC));
  expect(saved.minRemainingSec >= saved.minPaySec).toBe(true);
});
