import { afterAll, afterEach, beforeAll, beforeEach, expect, test } from 'bun:test';
import fc from 'fast-check';
import { setupTestDb, type TestDb } from '../../../test/db-setup';
import { accounts, rewardPrefs } from '../../db/schema';
import { AppError } from '../../lib/errors';
import { DEFAULT_MIX, mixesAt, splitByMix, storeMix, validateMix } from './mix';
import { addrOf, randomMix, rng } from './testkit';
import { resetRewardSettings, rewardSettings } from './tiers';
import { MIX_ASSETS, ROUTES } from './types';

let t: TestDb;
beforeAll(async () => {
  t = await setupTestDb();
});
beforeEach(async () => {
  await t.reset();
});
afterEach(resetRewardSettings);
afterAll(async () => {
  await t.close();
});

const refused = (fn: () => unknown, reason?: string) => {
  try {
    fn();
  } catch (e) {
    expect(e).toBeInstanceOf(AppError);
    if (reason) expect((e as AppError).details).toEqual({ reason });
    return;
  }
  throw new Error('expected a refusal');
};

test('validation and snapshot at epoch end', async () => {
  expect(validateMix({ HYPE: 50, USDC: 50 }, 0)).toEqual({ HYPE: 50, USDC: 50 });
  expect(validateMix({ HYPE: 25, kHYPE: 25, USDC: 50 }, 1)).toEqual({ HYPE: 25, kHYPE: 25, USDC: 50 });
  refused(() => validateMix({ HYPE: 25, kHYPE: 25, USDC: 50 }, 0)); // tier 0: two slots
  refused(() => validateMix({ HYPE: 50, USDC: 49 }, 1)); // sum 99
  refused(() => validateMix({ HYPE: 50.5, USDC: 49.5 }, 1)); // not integers
  refused(() => validateMix({ HYPE: 0, USDC: 100 }, 1)); // zero entry
  refused(() => validateMix({ HYPE: 120, USDC: -20 }, 1));
  refused(() => validateMix({}, 1));
  refused(() => validateMix({ TSLAon: 50, USDC: 50 }, 1), 'not_offered'); // stock route off
  refused(() => validateMix({ 'hyperevm:SPYon': 100 }, 1), 'not_offered');
  refused(() => validateMix({ USDC_HL: 100 }, 1), 'not_offered'); // HyperCore route not configured
  rewardSettings.hypercoreRoute = true;
  expect(validateMix({ USDC_HL: 100 }, 1)).toEqual({ USDC_HL: 100 });

  // snapshot: the mix in force at the window end, even when changed after it
  const [a] = await t.db
    .insert(accounts)
    .values({ address: addrOf(1) })
    .returning();
  const id = (a as { id: string }).id;
  const end = new Date('2026-12-15T00:00:00Z');
  const ms = (d: number) => new Date(end.getTime() + d);
  await storeMix(id, { HYPE: 100 }, ms(-3_600_000));
  await storeMix(id, { kHYPE: 40, USDC: 60 }, ms(-1));
  await storeMix(id, { HYPE: 10, USDC: 90 }, ms(1)); // after the end: next epoch
  expect((await mixesAt([id], end, t.db)).get(id)).toEqual({ kHYPE: 40, USDC: 60 });
  expect((await mixesAt([id], ms(0), t.db)).get(id)).toEqual({ kHYPE: 40, USDC: 60 });
  expect((await mixesAt([id], ms(-3_000_000), t.db)).get(id)).toEqual({ HYPE: 100 });
  expect((await mixesAt([id], ms(10), t.db)).get(id)).toEqual({ HYPE: 10, USDC: 90 });
  expect((await mixesAt([id], ms(-7_200_000), t.db)).get(id)).toEqual(DEFAULT_MIX);
  const [row] = await t.db.select().from(rewardPrefs);
  expect(row?.mix).toEqual({ HYPE: 10, USDC: 90 }); // reward_prefs holds the latest
});

test('split exact and unlinked HL goes to USDC', () => {
  // 1,000,001 micros at 33/33/34: floors 330000+330000+340000 = 1,000,000; remainder 1 to the largest (kHYPE 34)
  expect(splitByMix(1_000_001n, { HYPE: 33, USDC: 33, kHYPE: 34 }, false, false)).toEqual({
    'elysium:HYPE': 330_000n,
    'elysium:kHYPE': 340_001n,
    'elysium:USDC': 330_000n,
    'hypercore:USDC': 0n,
  });
  // ties: USDC first
  expect(splitByMix(3n, { HYPE: 50, USDC: 50 }, false, false)['elysium:USDC']).toBe(2n);
  // USDC_HL unlinked: merged into elysium:USDC
  expect(splitByMix(1_000n, { USDC_HL: 70, HYPE: 30 }, false, false)).toEqual({
    'elysium:HYPE': 300n,
    'elysium:kHYPE': 0n,
    'elysium:USDC': 700n,
    'hypercore:USDC': 0n,
  });
  expect(splitByMix(1_000n, { USDC_HL: 70, HYPE: 30 }, true, false)['hypercore:USDC']).toBe(700n);
  // fuzz: every split sums to paid exactly, no route negative
  const r = rng(7);
  fc.assert(
    fc.property(
      fc.bigInt({ min: 0n, max: 10n ** 13n }),
      fc.integer({ min: 1, max: 1_000_000 }),
      fc.boolean(),
      (paid, seed, linked) => {
        r.next();
        const mix = randomMix(rng(seed), 4, MIX_ASSETS);
        const out = splitByMix(paid, mix, linked, false);
        const sum = ROUTES.reduce((s, k) => s + out[k], 0n);
        return sum === paid && ROUTES.every((k) => out[k] >= 0n);
      },
    ),
    { numRuns: 2000 },
  );
});

test('default mix', async () => {
  expect(DEFAULT_MIX).toEqual({ USDC: 100 });
  const [a] = await t.db
    .insert(accounts)
    .values({ address: addrOf(2) })
    .returning();
  const id = (a as { id: string }).id;
  expect((await mixesAt([id], new Date(), t.db)).get(id)).toEqual({ USDC: 100 });
  expect(splitByMix(12_345n, DEFAULT_MIX, false, false)['elysium:USDC']).toBe(12_345n);
});

test('BACKLOG 71.6: mix slots follow the spec (any split such as 50/50 for everyone; $HYVR tiers add slots)', () => {
  // Overview 1: "Mix: any split, e.g. 50% HYPE / 50% NVDAon"; Overview 6: $HYVR gives "extra reward-mix slots".
  // The spec names no counts; todo 13 R6 set MIX_SLOTS "2,4,4,4". Tier 0 takes a two-asset split, refuses a third.
  resetRewardSettings();
  expect(rewardSettings.mixSlots).toEqual([2, 4, 4, 4]);
  expect(validateMix({ HYPE: 50, USDC: 50 }, 0)).toBeTruthy();
  expect(() => validateMix({ HYPE: 50, USDC: 30, kHYPE: 20 }, 0)).toThrow('tier 0 allows at most 2 assets');
  for (const tier of [1, 2, 3] as const)
    expect(validateMix({ HYPE: 50, USDC: 30, kHYPE: 20 }, tier)).toBeTruthy();
});
