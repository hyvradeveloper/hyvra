import { afterAll, beforeAll, beforeEach, expect, test } from 'bun:test';
import { setupTestDb, type TestDb } from '../../../test/db-setup';
import { reloadOrders } from '../../db/schema';
import { closeRedis } from '../../lib/redis';
import { clearCardKeys, fakeEscrow } from '../cards/testkit';
import { fillerDeps } from './filler';
import { REFUND_EVERY_MS } from './jobs';
import { refunderDeps, refundPass } from './refunder';

let t: TestDb;
let f: ReturnType<typeof fakeEscrow>;
const saved = { ...refunderDeps };
beforeAll(async () => {
  t = await setupTestDb();
});
beforeEach(async () => {
  await t.reset();
  await clearCardKeys();
  f = fakeEscrow();
  refunderDeps.escrow = () => f.e;
});
afterAll(async () => {
  Object.assign(refunderDeps, saved);
  await t.close();
  await closeRedis();
});

test('refunds with filler and indexer off', async () => {
  // filler off: nothing ever fills; indexer off: reload_orders stays empty
  fillerDeps.escrow = () => null;
  const user = '0x00000000000000000000000000000000000000a1' as const;
  const ids = [1, 2, 3].map(() => f.open(user, `0x${'22'.repeat(32)}`, 10_000_000n));
  f.state.now += 300n;
  const later = [4, 5].map(() => f.open(user, `0x${'22'.repeat(32)}`, 10_000_000n));
  expect(await t.db.select().from(reloadOrders)).toHaveLength(0);

  expect((await refundPass(new Date())).refunded).toBe(0);
  f.state.now += 600n; // first three are due
  expect((await refundPass(new Date())).refunded).toBe(3);
  expect(f.state.refunds).toEqual(ids);
  f.state.now += 300n;
  expect((await refundPass(new Date())).refunded).toBe(2);
  expect(f.state.refunds).toEqual([...ids, ...later]);
  expect((await refundPass(new Date())).refunded).toBe(0);
  // the job runs well inside 60 s
  expect(REFUND_EVERY_MS).toBeLessThanOrEqual(60_000);
  fillerDeps.escrow = saved.escrow as never;
});

test('a filled order between due ones does not stop the pass', async () => {
  const user = '0x00000000000000000000000000000000000000a2' as const;
  const a = f.open(user, `0x${'33'.repeat(32)}`, 1_000_000n);
  const b = f.open(user, `0x${'33'.repeat(32)}`, 1_000_000n);
  const c = f.open(user, `0x${'33'.repeat(32)}`, 1_000_000n);
  await f.e.fill(b, `0x${'00'.repeat(32)}`);
  f.state.now += 1_000n;
  expect((await refundPass(new Date())).refunded).toBe(2);
  expect(f.state.refunds).toEqual([a, c]);
});
