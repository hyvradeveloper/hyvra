import { afterAll, beforeAll, expect, test } from 'bun:test';
import { eq } from 'drizzle-orm';
import { setupTestDb, type TestDb } from '../../../test/db-setup';
import { sponsorBudget, sponsorSpend } from '../../db/schema';
import type { Bundler } from './bundler';
import { settleSponsorships, UNSENT_RELEASE_MS } from './jobs';
import { setAccountsDeps } from './service';
import { attachUserOpHash, reserveSponsor } from './sponsor';

let t: TestDb;
const H1 = `0x${'11'.repeat(32)}` as const;
const H2 = `0x${'22'.repeat(32)}` as const;
beforeAll(async () => {
  t = await setupTestDb();
  await t.db.delete(sponsorSpend);
  await t.db.delete(sponsorBudget);
  const bundler = {
    receipt: async (h: string) =>
      h === H1 ? { success: false, txHash: H1, actualGasCost: 10n ** 15n } : null,
  } as unknown as Bundler;
  setAccountsDeps({ client: {} as never, bundler, chainId: 99901 });
});
afterAll(async () => {
  setAccountsDeps(undefined);
  await t.close();
});

test('settle job: mined ops settle (even reverted), unsent and unmined ones release', async () => {
  const now = new Date();
  const limits = { totalMicros: 10n ** 9n, dailyMicros: 10n ** 9n, perAccountDailyOps: 100 };
  const base = {
    accountId: 'acct-j',
    purpose: 'reload',
    estimatedCostWei: 10n ** 16n,
    hypeUsdMicros: 50_000_000n,
    now,
    limits,
  };
  for (const prepId of ['j-mined', 'j-pending', 'j-unsent'])
    expect((await reserveSponsor({ ...base, prepId })).ok).toBe(true);
  await attachUserOpHash('j-mined', H1);
  await attachUserOpHash('j-pending', H2);
  expect(await settleSponsorships(now)).toEqual({ settled: 1, released: 0 });
  const later = new Date(now.getTime() + UNSENT_RELEASE_MS + 1000);
  expect(await settleSponsorships(later)).toEqual({ settled: 0, released: 1 });
  const rows = await t.db.select().from(sponsorSpend).where(eq(sponsorSpend.accountId, 'acct-j'));
  const by = Object.fromEntries(rows.map((r) => [r.prepId, r]));
  expect(by['j-mined']?.status).toBe('settled');
  expect(by['j-mined']?.actualMicros).toBe(50_000n);
  expect(by['j-unsent']?.status).toBe('released');
  expect(by['j-pending']?.status).toBe('reserved');
  expect(await settleSponsorships(new Date(now.getTime() + 2 * 60 * 60_000))).toEqual({
    settled: 0,
    released: 1,
  });
});
