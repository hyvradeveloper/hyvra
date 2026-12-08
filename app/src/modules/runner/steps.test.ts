import { describe, expect, test } from 'bun:test';
import fc from 'fast-check';
import { computeCore } from '../rewards/engine';
import { leavesFile } from '../rewards/leaves';
import { acct, randomMix, rng } from '../rewards/testkit';
import type { Mix } from '../rewards/types';
import { leafUnits, splitParts } from './steps';

describe('runner pure steps', () => {
  test('leaf units fuzz', () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 1, max: 1_000_000 }),
        fc.integer({ min: 1, max: 40 }),
        fc.bigInt(1n, 10n ** 23n),
        fc.bigInt(1n, 10n ** 23n),
        (seed, n, uH, uK) => {
          const r = rng(seed);
          const accts = Array.from({ length: n }, (_, i) => acct(i, BigInt(r.int(1, 50_000_000))));
          const mixes = new Map<string, Mix>(
            accts.map((a) => [a.accountId, randomMix(r, 3, ['HYPE', 'kHYPE', 'USDC'])]),
          );
          const res = {
            window: { epoch: 1, start: new Date(0), end: new Date(86_400_000) },
            ...computeCore(accts, mixes, 10n ** 12n, 2_000_000_000n),
          };
          const exec = [
            { route: 'elysium:HYPE' as const, status: 'executed' as const, units: uH },
            { route: 'elysium:kHYPE' as const, status: 'executed' as const, units: uK },
          ];
          const f = leavesFile(res, exec);
          for (const e of exec) {
            const routeUsd = res.routeTotals[e.route];
            const leaves = f.leaves.filter((l) => l.route === e.route);
            if (routeUsd === 0n) continue;
            let sum = 0n;
            for (const l of leaves) {
              expect(BigInt(l.units)).toBe(leafUnits(BigInt(l.usdMicros), e.units, routeUsd));
              sum += BigInt(l.units);
            }
            expect(sum <= e.units).toBe(true);
            expect(e.units - sum < BigInt(Math.max(1, leaves.length))).toBe(true);
          }
        },
      ),
      { numRuns: 300 },
    );
  });
  test('split parts are equal and sum to the total', () => {
    fc.assert(
      fc.property(fc.bigInt(1n, 10n ** 12n), fc.bigInt(1n, 10n ** 10n), (total, m) => {
        const max = m < total / 1000n ? total / 1000n + 1n : m;
        const p = splitParts(total, max);
        expect(p.reduce((a, b) => a + b, 0n)).toBe(total);
        expect(p.length).toBe(Number((total + max - 1n) / max));
        for (const x of p.slice(0, -1)) expect(x <= max).toBe(true);
      }),
    );
    expect(splitParts(5_000_000_000n, 2_000_000_000n)).toEqual([
      1_666_666_666n,
      1_666_666_666n,
      1_666_666_668n,
    ]);
  });
});
