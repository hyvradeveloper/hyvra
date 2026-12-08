import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { setupTestDb, type TestDb } from '../../../test/db-setup';
import { reloadOrders } from '../../db/schema';
import { closeRedis } from '../../lib/redis';
import { allowReload } from './index';
import { makeAccount } from './testkit';
import { checkVelocity, velocitySettings } from './velocity';

let t: TestDb;
const saved = { ...velocitySettings };
beforeAll(async () => {
  t = await setupTestDb();
});
beforeEach(async () => {
  await t.reset();
  Object.assign(velocitySettings, saved);
});
afterAll(async () => {
  Object.assign(velocitySettings, saved);
  await t.close();
  await closeRedis();
});

let nextId = 1n;
const order = (accountId: string, amount: bigint, status = 'open', ageSec = 60) =>
  t.db.insert(reloadOrders).values({
    id: nextId++,
    accountId,
    amount: amount.toString(),
    fee: '0',
    status,
    deadline: new Date(Date.now() + (900 - ageSec) * 1000),
  });

describe('velocity', () => {
  test('day cap and global cap', async () => {
    expect(velocitySettings.accountDayMicros).toBe(250_000_000n);
    expect(velocitySettings.globalDayMicros).toBe(5_000_000_000n);
    const a = await makeAccount(t.db, 1, { ageDays: 1 });
    // a reload up to the cap is fine; one micro over is refused with the amount left
    expect(await checkVelocity(a.id, 250_000_000n)).toMatchObject({ ok: true });
    expect(await checkVelocity(a.id, 250_000_001n)).toEqual({
      ok: false,
      reason: 'velocity_day',
      left: 250_000_000n,
    });
    await order(a.id, 200_000_000n);
    await order(a.id, 99_000_000n, 'refunded'); // a refunded order frees its cap
    expect(await checkVelocity(a.id, 50_000_000n)).toMatchObject({ ok: true });
    expect(await checkVelocity(a.id, 50_000_001n)).toEqual({
      ok: false,
      reason: 'velocity_day',
      left: 50_000_000n,
    });
    expect(await allowReload(a.id, 60_000_000n)).toEqual({
      ok: false,
      reason: 'velocity_day',
      leftMicros: 50_000_000n,
    });
    // an account 7 days old or more has no mirror cap (the contract's caps stay the limit)
    const old = await makeAccount(t.db, 2, { ageDays: 8 });
    expect(await checkVelocity(old.id, 400_000_000n)).toMatchObject({ ok: true });
    // global cap: 4,800 USDC by other accounts leaves 5,000 - 4,800 - 200 = 0 for anyone... use the old account
    velocitySettings.globalDayMicros = 1_000_000_000n;
    await order(old.id, 700_000_000n);
    expect(await checkVelocity(old.id, 100_000_000n)).toMatchObject({ ok: true }); // 1,000 - 200 - 700 = 100 left
    expect(await checkVelocity(old.id, 100_000_001n)).toEqual({
      ok: false,
      reason: 'velocity_global',
      left: 100_000_000n,
    });
    // an order from yesterday does not count today
    const b = await makeAccount(t.db, 3, { ageDays: 1 });
    await t.db.insert(reloadOrders).values({
      id: nextId++,
      accountId: b.id,
      amount: '250000000',
      fee: '0',
      status: 'filled',
      deadline: new Date(Date.now() - 2 * 86_400_000),
    });
    expect(await checkVelocity(b.id, 100_000_000n)).toMatchObject({ ok: true });
  });
});
