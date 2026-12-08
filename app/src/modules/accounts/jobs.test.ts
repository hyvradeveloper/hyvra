import { afterAll, beforeAll, expect, test } from 'bun:test';
import { eq } from 'drizzle-orm';
import { setupTestDb, type TestDb } from '../../../test/db-setup';
import { sponsorBudget, sponsorSpend } from '../../db/schema';
import type { Bundler } from './bundler';
import { EXPIRY_GRACE_MS, settleSponsorships, UNSENT_RELEASE_MS } from './jobs';
import { setAccountsDeps } from './service';
import { attachUserOpHash, paymasterValidUntil, reserveSponsor } from './sponsor';

let t: TestDb;
const mined: string[] = []; // hashes mined through another bundler (ind1-M1)
const H1 = `0x${'11'.repeat(32)}` as const;
const H2 = `0x${'22'.repeat(32)}` as const;
const H3 = `0x${'33'.repeat(32)}` as const;
beforeAll(async () => {
  t = await setupTestDb();
  await t.db.delete(sponsorSpend);
  await t.db.delete(sponsorBudget);
  const bundler = {
    receipt: async (h: string) =>
      h === H1
        ? { success: false, txHash: H1, actualGasCost: 10n ** 15n }
        : mined.includes(h)
          ? { success: true, txHash: h, actualGasCost: 10n ** 16n }
          : null,
  } as unknown as Bundler;
  setAccountsDeps({ client: {} as never, bundler, chainId: 99901 });
});
afterAll(async () => {
  setAccountsDeps(undefined);
  await t.close();
});

test('settle job: mined ops settle (even reverted); unsent ones release; unmined ones wait for validUntil', async () => {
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
  for (const prepId of ['j-mined', 'j-pending', 'j-unsent', 'j-noexpiry'])
    expect((await reserveSponsor({ ...base, prepId })).ok).toBe(true);
  const validUntil = new Date(now.getTime() + 30 * 60_000);
  await attachUserOpHash('j-mined', H1, validUntil);
  await attachUserOpHash('j-pending', H2, validUntil);
  await attachUserOpHash('j-noexpiry', H3, null);
  expect(await settleSponsorships(now)).toEqual({ settled: 1, released: 0 });
  const later = new Date(now.getTime() + UNSENT_RELEASE_MS + 1000);
  expect(await settleSponsorships(later)).toEqual({ settled: 0, released: 1 });
  const rows = await t.db.select().from(sponsorSpend).where(eq(sponsorSpend.accountId, 'acct-j'));
  const by = Object.fromEntries(rows.map((r) => [r.prepId, r]));
  expect(by['j-mined']?.status).toBe('settled');
  expect(by['j-mined']?.actualMicros).toBe(50_000n);
  expect(by['j-unsent']?.status).toBe('released');
  expect(by['j-pending']?.status).toBe('reserved');
  // still inside validUntil + grace: held
  const atExpiry = new Date(validUntil.getTime() + EXPIRY_GRACE_MS);
  expect(await settleSponsorships(atExpiry)).toEqual({ settled: 0, released: 0 });
  // past it, the signature can no longer be mined: released. No known expiry: held, still counted.
  expect(await settleSponsorships(new Date(atExpiry.getTime() + 1000))).toEqual({ settled: 0, released: 1 });
  expect(await settleSponsorships(new Date(now.getTime() + 30 * 86_400_000))).toEqual({
    settled: 0,
    released: 0,
  });
  const [held] = await t.db.select().from(sponsorSpend).where(eq(sponsorSpend.prepId, 'j-noexpiry'));
  expect(held?.status).toBe('reserved');
});

test('paymasterValidUntil reads the Pimlico singleton head (mode byte, uint48 validUntil, uint48 validAfter)', () => {
  const until = 1_765_000_000;
  const data = `0x01${until.toString(16).padStart(12, '0')}${'0'.repeat(12)}${'ab'.repeat(65)}` as const;
  expect(paymasterValidUntil(data)?.getTime()).toBe(until * 1000);
  expect(paymasterValidUntil(`0x00${'0'.repeat(24)}`)).toBeNull(); // validUntil 0: no expiry
  expect(paymasterValidUntil('0x01')).toBeNull(); // too short to read
  expect(paymasterValidUntil(undefined)).toBeNull();
});

/**
 * ind1-M1 regression (port of .audit-grade/poc/sponsor-self-submit.test.ts): three sponsored ops fill a per-account
 * cap of 3 and the client sends all three through another bundler, never calling account.submit. Before the fix the
 * job released all three as unsent (spent 0) and a fourth was sponsored the same day; now prepare binds each hash,
 * the job settles all three from their receipts, and the fourth is refused.
 */
test('ind1-M1: self-submitted sponsored ops settle from the receipt and keep counting against the caps', async () => {
  const now = new Date();
  const limits = { totalMicros: 10n ** 9n, dailyMicros: 10n ** 9n, perAccountDailyOps: 3 };
  const base = {
    accountId: 'acct-poc',
    purpose: 'reload',
    estimatedCostWei: 10n ** 16n,
    hypeUsdMicros: 50_000_000n,
    limits,
  };
  const hashes: Record<string, `0x${string}`> = {
    p1: `0x${'a1'.repeat(32)}`,
    p2: `0x${'a2'.repeat(32)}`,
    p3: `0x${'a3'.repeat(32)}`,
  };
  for (const [prepId, hash] of Object.entries(hashes)) {
    expect((await reserveSponsor({ ...base, prepId, now })).ok).toBe(true);
    await attachUserOpHash(prepId, hash, new Date(now.getTime() + 5 * 60_000)); // what prepareUserOp now does
  }
  expect((await reserveSponsor({ ...base, prepId: 'p4', now })).ok).toBe(false);
  mined.push(...Object.values(hashes));
  const later = new Date(now.getTime() + UNSENT_RELEASE_MS + 1000);
  expect(await settleSponsorships(later)).toEqual({ settled: 3, released: 0 });
  const rows = await t.db.select().from(sponsorSpend).where(eq(sponsorSpend.accountId, 'acct-poc'));
  expect(
    rows.filter((x) => x.prepId !== 'p4').every((x) => x.status === 'settled' && x.actualMicros === 500_000n),
  ).toBe(true);
  // The same account is NOT sponsored again the same day: the cap of 3 ops binds.
  expect((await reserveSponsor({ ...base, prepId: 'p5', now: later })).ok).toBe(false);
});
