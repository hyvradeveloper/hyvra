import { describe, expect, test } from 'bun:test';
import fc from 'fast-check';
import { planReload } from './planner';

const amt = fc.bigInt({ min: 0n, max: 400_000_000n });

describe('planner', () => {
  test('fuzz caps and floor', () => {
    fc.assert(
      fc.property(
        amt,
        amt,
        amt,
        amt,
        amt,
        amt,
        amt,
        fc.bigInt({ min: 1n, max: 5_000_000n }),
        (
          balance,
          floor,
          target,
          maxPerReload,
          dailyCapLeft,
          accountDayCapLeft,
          globalDayCapLeft,
          minReload,
        ) => {
          const i = {
            balance,
            floor,
            target,
            maxPerReload,
            dailyCapLeft,
            accountDayCapLeft,
            globalDayCapLeft,
            minReload,
          };
          const r = planReload(i);
          expect(r >= 0n).toBe(true);
          if (balance >= floor) expect(r).toBe(0n);
          if (r > 0n) {
            for (const cap of [maxPerReload, dailyCapLeft, accountDayCapLeft, globalDayCapLeft])
              expect(r <= cap).toBe(true);
            expect(r <= target - balance).toBe(true);
            expect(r >= minReload).toBe(true);
            // the result is exactly the smallest bound (R1)
            const bounds = [
              target - balance,
              maxPerReload,
              dailyCapLeft,
              accountDayCapLeft,
              globalDayCapLeft,
            ];
            let least = bounds[0] as bigint;
            for (const b of bounds) if (b < least) least = b;
            expect(r).toBe(least);
          }
        },
      ),
      { numRuns: 2_000 },
    );
  });

  test('examples', () => {
    const base = {
      balance: 10_000_000n,
      floor: 20_000_000n,
      target: 100_000_000n,
      maxPerReload: 50_000_000n,
      dailyCapLeft: 250_000_000n,
      accountDayCapLeft: 250_000_000n,
      globalDayCapLeft: 5_000_000_000n,
      minReload: 1_000_000n,
    };
    expect(planReload(base)).toBe(50_000_000n);
    expect(planReload({ ...base, dailyCapLeft: 30_000_000n })).toBe(30_000_000n);
    expect(planReload({ ...base, balance: 20_000_000n })).toBe(0n);
    expect(planReload({ ...base, globalDayCapLeft: 999_999n })).toBe(0n);
  });
});
