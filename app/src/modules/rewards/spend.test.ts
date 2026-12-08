import { expect, test } from 'bun:test';
import fc from 'fast-check';
import { type FeedTxn, feedCovers, feedNet, feedSpend, refundCarry, spentReloadFallback } from './spend';

const T0 = Date.parse('2026-12-14T00:00:00Z');
const at = (min: number) => new Date(T0 + min * 60_000);
const W = { start: at(0), end: at(24 * 60) };
const EX = ['4829', '6010', '6011', '6012', '6050', '6051', '6211', '7995'];
const tx = (
  min: number,
  amount: bigint,
  mcc: string | null = '5814',
  status = 'completed',
  currency = 'USD',
): FeedTxn => ({
  at: at(min),
  amount,
  mcc,
  status,
  currency,
});

test('refunds netted, excluded MCC removed, floor 0', () => {
  const rows = [
    tx(10, -50_000_000n), // purchase 50
    tx(20, -20_000_000n, '5411'), // purchase 20
    tx(30, 15_000_000n, '5411'), // merchant refund 15
    tx(40, -100_000_000n, '6011'), // ATM cash: excluded
    tx(41, -30_000_000n, '7995'), // gambling: excluded
    tx(42, 5_000_000n, '6011'), // excluded refund ignored too
    tx(50, 200_000_000n, null), // card load (no MCC): not a refund
    tx(60, -9_000_000n, '5814', 'pending'), // not settled
    tx(61, -9_000_000n, '5814', 'reversed'),
    tx(62, -9_000_000n, '5814', 'completed', 'EUR'), // not USD
    tx(-1, -70_000_000n), // before the window
    tx(24 * 60, -70_000_000n), // at the window end: next window
  ];
  expect(feedSpend(rows, W, EX)).toBe(55_000_000n);
  // more refunds than purchases: floor 0
  expect(feedSpend([tx(1, -5_000_000n), tx(2, 8_000_000n, '5411')], W, EX)).toBe(0n);
  expect(feedSpend([], W, EX)).toBe(0n);
  // each settled status counts
  expect(
    feedSpend([tx(1, -1n, '1', 'settled'), tx(2, -1n, '1', 'success'), tx(3, -1n, '1', 'completed')], W, EX),
  ).toBe(3n);
});

test('spent reload fallback worked examples', () => {
  const b = (min: number, balance: bigint) => ({ at: at(min), balance });
  const r = (min: number, amount: bigint) => ({ at: at(min), amount });
  // 1) one reload: (10 + 50) - 20 = 40
  expect(spentReloadFallback([b(0, 10_000_000n), b(120, 20_000_000n)], [r(60, 50_000_000n)])).toBe(
    40_000_000n,
  );
  // 2) two reloads: (0 + 100) - 30 = 70, then (30 + 50) - 10 = 70; total 140
  expect(
    spentReloadFallback(
      [b(0, 0n), b(100, 30_000_000n), b(300, 10_000_000n)],
      [r(60, 100_000_000n), r(200, 50_000_000n)],
    ),
  ).toBe(140_000_000n);
  // 3) the balance rose (a merchant refund): (10 + 10) - 25 < 0 -> 0 for that interval
  expect(spentReloadFallback([b(0, 10_000_000n), b(90, 25_000_000n)], [r(60, 10_000_000n)])).toBe(0n);
  // 4) no balance after the last reload proves nothing: only the first interval counts, (0 + 40) - 15 = 25
  expect(
    spentReloadFallback([b(0, 0n), b(100, 15_000_000n)], [r(60, 40_000_000n), r(200, 60_000_000n)]),
  ).toBe(25_000_000n);
  // 5) two reloads with no sample between are one: (5 + 20 + 30) - 15 = 40; spending older money is capped at
  //    the sum reloaded: (100 + 10) - 0 = 110 -> 10
  expect(
    spentReloadFallback([b(0, 5_000_000n), b(500, 15_000_000n)], [r(60, 20_000_000n), r(90, 30_000_000n)]),
  ).toBe(40_000_000n);
  expect(spentReloadFallback([b(0, 100_000_000n), b(90, 0n)], [r(60, 10_000_000n)])).toBe(10_000_000n);
  expect(spentReloadFallback([b(0, 5n)], [])).toBe(0n);
});

test('spent reload fuzz: never negative, never above total reloaded', () => {
  const sample = fc.record({
    min: fc.integer({ min: 0, max: 1440 }),
    v: fc.bigInt({ min: 0n, max: 10n ** 12n }),
  });
  fc.assert(
    fc.property(fc.array(sample, { maxLength: 30 }), fc.array(sample, { maxLength: 15 }), (bs, rs) => {
      const out = spentReloadFallback(
        bs.map((x) => ({ at: at(x.min), balance: x.v })),
        rs.map((x) => ({ at: at(x.min), amount: x.v })),
      );
      const total = rs.reduce((s, x) => s + x.v, 0n);
      return out >= 0n && out <= total;
    }),
    { numRuns: 2000 },
  );
});

test('feed gap: a sync gap over 2 h switches the card to spent-reload', () => {
  const every = (step: number) =>
    Array.from({ length: Math.floor(1440 / step) }, (_, i) => at((i + 1) * step));
  expect(feedCovers(every(60), W, 7200)).toBe(true);
  expect(feedCovers(every(150), W, 7200)).toBe(false);
  expect(feedCovers([], W, 7200)).toBe(false);
  expect(feedCovers([], { start: at(0), end: at(90) }, 7200)).toBe(true); // a short final window
});

test('SR-L6: refunds a window cannot absorb carry forward until later spend absorbs them', () => {
  const L = Date.parse('2026-12-14T00:00:00Z');
  const D = 86_400_000;
  const tx = (day: number, amount: bigint, mcc: string | null = '5411'): FeedTxn => ({
    at: new Date(L + day * D + 60_000),
    amount,
    currency: 'USD',
    mcc,
    status: 'completed',
  });
  const txns = [tx(0, -100n), tx(1, 100n), tx(1, -30n), tx(2, -20n), tx(3, -500n)];
  expect(feedNet(txns, { start: new Date(L + D), end: new Date(L + 2 * D) }, [])).toBe(-70n);
  expect(refundCarry(txns, 1, L, [])).toBe(0n); // nothing before window 1
  expect(refundCarry(txns, 2, L, [])).toBe(0n); // window 1 net +100
  expect(refundCarry(txns, 3, L, [])).toBe(70n); // window 2: 30 bought, 100 refunded -> net -70 -> carry 70
  expect(refundCarry(txns, 4, L, [])).toBe(50n); // window 3 bought 20
  expect(refundCarry([tx(0, -100n), tx(1, 100n)], 3, L, [])).toBe(100n);
  expect(refundCarry([tx(0, -100n), tx(1, 100n), tx(2, -40n)], 4, L, [])).toBe(60n);
  // a card load (credit, no MCC) is never a refund
  expect(refundCarry([tx(1, 100n, null)], 3, L, [])).toBe(0n);
});
