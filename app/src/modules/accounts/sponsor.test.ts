import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import fc from 'fast-check';
import { setupTestDb, type TestDb } from '../../../test/db-setup';
import { sponsorBudget, sponsorSpend } from '../../db/schema';
import {
  CONSTANT_PRICE_AT,
  hypePrice,
  PRICE_MAX_AGE_S,
  priceFresh,
  releaseSponsor,
  reserveSponsor,
  type SponsorLimits,
  settleByPrep,
  sponsorAllowed,
  usdMicrosOf,
} from './sponsor';

let t: TestDb;
beforeAll(async () => {
  t = await setupTestDb();
});
beforeEach(async () => {
  await t.db.delete(sponsorSpend);
  await t.db.delete(sponsorBudget);
});
afterAll(async () => {
  await t.close();
});

const NOW = new Date('2026-12-11T12:00:00Z');
const PRICE = 50_000_000n; // 50 USD per HYPE
const weiFor = (micros: bigint) => (micros * 10n ** 18n) / PRICE; // cost in wei that prices to `micros`
let seq = 0;
const reserve = (micros: bigint, limits: SponsorLimits, accountId = 'acct-a', now = NOW) =>
  reserveSponsor({
    prepId: `p${seq++}`,
    accountId,
    purpose: 'reload',
    estimatedCostWei: weiFor(micros),
    hypeUsdMicros: PRICE,
    now,
    limits,
  });

const budget = async () => {
  const rows = await t.db.select().from(sponsorBudget);
  return Object.fromEntries(rows.map((r) => [r.key, { spent: r.spentMicros, reserved: r.reservedMicros }]));
};

describe('sponsor price guard (fail closed, audit quick-1 L-6)', () => {
  test('the constant HYPE price is stamped at process start, not at now', () => {
    const later = new Date(CONSTANT_PRICE_AT.getTime() + 3_600_000);
    expect(hypePrice(later).at).toEqual(CONSTANT_PRICE_AT);
  });

  test('the stale-price guard fires once the constant is older than its max age', () => {
    const at = new Date('2026-12-11T12:00:00Z');
    const fresh = new Date(at.getTime() + PRICE_MAX_AGE_S * 1000);
    const stale = new Date(at.getTime() + PRICE_MAX_AGE_S * 1000 + 1);
    expect(priceFresh(hypePrice(fresh, at).at, fresh)).toBe(true);
    expect(priceFresh(hypePrice(stale, at).at, stale)).toBe(false);
    // a day into the run the constant can never count as fresh
    const dayLater = new Date(CONSTANT_PRICE_AT.getTime() + 86_400_000);
    expect(priceFresh(hypePrice(dayLater).at, dayLater)).toBe(false);
  });
});

describe('sponsor budget', () => {
  test('usd conversion rounds up', () => {
    expect(usdMicrosOf(10n ** 18n, PRICE)).toBe(PRICE);
    expect(usdMicrosOf(1n, PRICE)).toBe(1n);
    expect(usdMicrosOf(0n, PRICE)).toBe(0n);
  });

  test('concurrent 50 requests never exceed budget', async () => {
    const limits = { totalMicros: 1_000_000n, dailyMicros: 700_000n, perAccountDailyOps: 1000 };
    const results = await Promise.all(
      Array.from({ length: 50 }, (_, i) => reserve(30_000n, limits, `acct-${i % 7}`)),
    );
    const ok = results.filter((r) => r.ok).length;
    expect(ok).toBe(23); // floor(700000 / 30000)
    expect(results.filter((r) => !r.ok).every((r) => !r.ok && r.reason === 'daily_budget')).toBe(true);
    const b = await budget();
    expect((b.total?.reserved ?? 0n) + (b.total?.spent ?? 0n)).toBeLessThanOrEqual(limits.totalMicros);
    expect(b['2026-12-11']?.reserved).toBe(23n * 30_000n);
    // the next day has its own daily cap, but the all-time cap still binds
    const next = new Date('2026-12-12T00:00:01Z');
    const more = await Promise.all(
      Array.from({ length: 50 }, (_, i) => reserve(30_000n, limits, `acct-${i % 7}`, next)),
    );
    expect(more.filter((r) => r.ok).length).toBe(10); // (1,000,000 - 690,000) / 30,000
    expect(more.some((r) => !r.ok && r.reason === 'total_budget')).toBe(true);
    const after = await budget();
    expect((after.total?.reserved ?? 0n) + (after.total?.spent ?? 0n)).toBeLessThanOrEqual(
      limits.totalMicros,
    );
  });

  test('per account quota', async () => {
    const limits = { totalMicros: 10n ** 12n, dailyMicros: 10n ** 12n, perAccountDailyOps: 20 };
    for (let i = 0; i < 20; i++) expect((await reserve(1n, limits, 'acct-q')).ok).toBe(true);
    expect(await reserve(1n, limits, 'acct-q')).toEqual({ ok: false, reason: 'per_account' });
    expect(await sponsorAllowed(1n, PRICE, NOW, 'acct-q', limits)).toEqual({
      ok: false,
      reason: 'per_account',
    });
    expect((await reserve(1n, limits, 'acct-other')).ok).toBe(true);
    // released ops do not count; a new UTC day resets
    expect((await reserve(1n, limits, 'acct-q', new Date('2026-12-12T00:00:00Z'))).ok).toBe(true);
  });

  test('settle books the actual, release frees the reservation, both once', async () => {
    const limits = { totalMicros: 1_000_000n, dailyMicros: 1_000_000n, perAccountDailyOps: 100 };
    seq = 1000;
    await reserve(100_000n, limits);
    await reserve(100_000n, limits);
    expect(await settleByPrep('p1000', weiFor(40_000n))).toBe(true);
    expect(await settleByPrep('p1000', weiFor(40_000n))).toBe(false);
    expect(await releaseSponsor('p1001')).toBe(true);
    expect(await releaseSponsor('p1001')).toBe(false);
    const b = await budget();
    expect(b.total).toEqual({ spent: 40_000n, reserved: 0n });
  });

  test('budget accounting fuzz', async () => {
    const limits = { totalMicros: 500_000n, dailyMicros: 300_000n, perAccountDailyOps: 1000 };
    const opArb = fc.oneof(
      fc.record({
        kind: fc.constant('reserve' as const),
        micros: fc.bigInt({ min: 1n, max: 120_000n }),
        day: fc.integer({ min: 0, max: 2 }),
      }),
      fc.record({
        kind: fc.constant('settle' as const),
        pick: fc.nat(),
        frac: fc.integer({ min: 0, max: 100 }),
      }),
      fc.record({ kind: fc.constant('release' as const), pick: fc.nat() }),
    );
    await fc.assert(
      fc.asyncProperty(fc.array(opArb, { minLength: 1, maxLength: 8 }), async (ops) => {
        await t.db.delete(sponsorSpend);
        await t.db.delete(sponsorBudget);
        const open: { prepId: string; micros: bigint }[] = [];
        let settledSum = 0n;
        for (const op of ops) {
          if (op.kind === 'reserve') {
            const prepId = `f${seq++}`;
            const r = await reserveSponsor({
              prepId,
              accountId: 'acct-f',
              purpose: 'reload',
              estimatedCostWei: weiFor(op.micros),
              hypeUsdMicros: PRICE,
              now: new Date(Date.UTC(2026, 11, 11 + op.day, 6)),
              limits,
            });
            if (r.ok) open.push({ prepId, micros: r.reservedMicros });
          } else if (open.length > 0) {
            const [target] = open.splice(op.pick % open.length, 1);
            if (!target) continue;
            if (op.kind === 'settle') {
              const actual = (target.micros * BigInt(op.frac)) / 100n;
              expect(await settleByPrep(target.prepId, weiFor(actual))).toBe(true);
              settledSum += usdMicrosOf(weiFor(actual), PRICE);
            } else {
              expect(await releaseSponsor(target.prepId)).toBe(true);
            }
          }
          const b = await budget();
          const total = b.total ?? { spent: 0n, reserved: 0n };
          expect(total.spent + total.reserved).toBeLessThanOrEqual(limits.totalMicros);
          for (const [k, v] of Object.entries(b))
            if (k !== 'total') expect(v.spent + v.reserved).toBeLessThanOrEqual(limits.dailyMicros);
          expect(total.spent).toBe(settledSum);
          expect(total.reserved).toBe(open.reduce((s, o) => s + o.micros, 0n));
        }
      }),
      { numRuns: 500 },
    );
  }, 120_000);
});
