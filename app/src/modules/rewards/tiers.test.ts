import { afterEach, expect, test } from 'bun:test';
import { mixSlots, owedFor, resetRewardSettings, rewardSettings, tierMultiplierBps } from './tiers';

afterEach(resetRewardSettings);

test('tier table and floor rounding', () => {
  expect([0, 1, 2, 3].map((t) => tierMultiplierBps(t as 0))).toEqual([10_000, 12_500, 15_000, 20_000]);
  expect([0, 1, 2, 3].map((t) => mixSlots(t as 0))).toEqual([2, 4, 4, 4]);
  expect(rewardSettings.baseRateBps).toBe(100);
  // 100 USD at tier 0 = 1.00 USD; at tier 3 = 2.00 USD
  expect(owedFor(100_000_000n, 0)).toBe(1_000_000n);
  expect(owedFor(100_000_000n, 1)).toBe(1_250_000n);
  expect(owedFor(100_000_000n, 2)).toBe(1_500_000n);
  expect(owedFor(100_000_000n, 3)).toBe(2_000_000n);
  // floor: 1.23 USD at 1.25% = 0.015375 -> 15375 micros; 0.79 USD at 1% = 7900; 99 micros at 1% = 0 (floored)
  expect(owedFor(1_230_000n, 1)).toBe(15_375n);
  expect(owedFor(790_000n, 0)).toBe(7_900n);
  expect(owedFor(99n, 0)).toBe(0n);
  expect(owedFor(133n, 1)).toBe(1n); // 1.6625 -> 1
  expect(owedFor(0n, 3)).toBe(0n);
  expect(owedFor(-5n, 3)).toBe(0n);
});
