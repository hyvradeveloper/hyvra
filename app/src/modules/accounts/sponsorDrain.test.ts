// PoC SR-M1: one free account drains the whole daily sponsor budget with gas-heavy arbitrary calls.
// Ported from the deep review (wt-audit/.security-review/app/src/poc/sponsor-drain.test.ts); it failed before the fix
// (attacker sponsored ops: 9, honest reload refused daily_budget) and passes with the per-op and per-account USD caps.
import { afterAll, beforeAll, beforeEach, expect, test } from 'bun:test';
import { setupTestDb, type TestDb } from '../../../test/db-setup';
import { sponsorBudget, sponsorSpend } from '../../db/schema';
import { releaseSponsor, reserveSponsor } from './sponsor';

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
const PRICE = 60_000_000n; // config default SPONSOR_HYPE_USD_MICROS
// Elysium block gas limit is 2^50 (chain-facts F4): a call that burns 100M gas at 0.5 gwei
const heavyOpWei = 100_000_000n * 500_000_000n; // 0.05 HYPE = 3 USD
const honestOpWei = 300_000n * 500_000_000n; // a normal reload open

test('one attacker account cannot exhaust the daily sponsor budget for everyone (default limits)', async () => {
  let attackerOk = 0;
  for (let i = 0; i < 20; i++) {
    const r = await reserveSponsor({
      prepId: `atk${i}`,
      accountId: 'attacker',
      purpose: 'pay',
      estimatedCostWei: heavyOpWei,
      hypeUsdMicros: PRICE,
      now: NOW,
    });
    if (r.ok) attackerOk++;
  }
  // top up the last dollar with one smaller op (wei that prices to 0.999 USD)
  const top = await reserveSponsor({
    prepId: 'atk-top',
    accountId: 'attacker',
    purpose: 'pay',
    estimatedCostWei: (999_000n * 10n ** 18n) / PRICE,
    hypeUsdMicros: PRICE,
    now: NOW,
  });
  if (top.ok) attackerOk++;
  console.log('attacker sponsored ops:', attackerOk, 'USD:', attackerOk * 3);
  const honest = await reserveSponsor({
    prepId: 'honest',
    accountId: 'honest-user',
    purpose: 'reload',
    estimatedCostWei: honestOpWei,
    hypeUsdMicros: PRICE,
    now: NOW,
  });
  console.log(
    'honest user result:',
    JSON.stringify(honest, (_k, v) => (typeof v === 'bigint' ? v.toString() : v)),
  );
  expect(honest.ok).toBe(true);
});

test('SR-M1: held (unsent) reservations count toward the per-account daily USD cap', async () => {
  // 0.2 USD each at the default caps (0.25 USD per op, 1 USD per account a day): the sixth is refused while all
  // five are still held (reserved, never sent), and another account is unaffected
  const op = (200_000n * 10n ** 18n) / PRICE;
  for (let i = 0; i < 5; i++) {
    const r = await reserveSponsor({
      prepId: `held${i}`,
      accountId: 'holder',
      purpose: 'pay',
      estimatedCostWei: op,
      hypeUsdMicros: PRICE,
      now: NOW,
    });
    expect(r.ok).toBe(true);
  }
  const sixth = await reserveSponsor({
    prepId: 'held5',
    accountId: 'holder',
    purpose: 'pay',
    estimatedCostWei: op,
    hypeUsdMicros: PRICE,
    now: NOW,
  });
  expect(sixth).toEqual({ ok: false, reason: 'per_account_usd' });
  const other = await reserveSponsor({
    prepId: 'other',
    accountId: 'other',
    purpose: 'pay',
    estimatedCostWei: op,
    hypeUsdMicros: PRICE,
    now: NOW,
  });
  expect(other.ok).toBe(true);
  // a released reservation frees its share; the next UTC day starts fresh
  await releaseSponsor('held0');
  expect(
    (
      await reserveSponsor({
        prepId: 'held6',
        accountId: 'holder',
        purpose: 'pay',
        estimatedCostWei: op,
        hypeUsdMicros: PRICE,
        now: NOW,
      })
    ).ok,
  ).toBe(true);
  expect(
    (
      await reserveSponsor({
        prepId: 'held7',
        accountId: 'holder',
        purpose: 'pay',
        estimatedCostWei: op,
        hypeUsdMicros: PRICE,
        now: new Date('2026-12-12T00:00:01Z'),
      })
    ).ok,
  ).toBe(true);
});

test('SR-M1: one op over the per-op USD cap is refused as op_cost', async () => {
  const r = await reserveSponsor({
    prepId: 'big',
    accountId: 'a',
    purpose: 'reload',
    estimatedCostWei: heavyOpWei,
    hypeUsdMicros: PRICE,
    now: NOW,
  });
  expect(r).toEqual({ ok: false, reason: 'op_cost' });
});
