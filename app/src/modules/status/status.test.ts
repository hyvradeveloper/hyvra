import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { setupTestDb, type TestDb } from '../../../test/db-setup';
import { call, data, testApp } from '../../api/testing';
import { accounts, cardPayments, epochRoutes, epochs, floats, reloadOrders } from '../../db/schema';
import { closeRedis } from '../../lib/redis';
import { geoipSettings, geoSettings, resetGeoip } from '../risk/geofence';
import { makeAccount } from '../risk/testkit';
import { getPublicStatus, type PublicStatus, resetStatusCache, statusDeps } from './status';

let t: TestDb;
const app = testApp();
const saved = { ...statusDeps };
let rpc = 0;
let failing = false;
let clock = new Date('2026-12-08T12:00:00Z');
beforeAll(async () => {
  t = await setupTestDb();
});
beforeEach(async () => {
  await t.reset();
  resetStatusCache();
  rpc = 0;
  failing = false;
  clock = new Date('2026-12-08T12:00:00Z');
  const wrap =
    <T>(v: T) =>
    async () => {
      rpc++;
      if (failing) throw new Error('rpc down');
      return v;
    };
  Object.assign(statusDeps, {
    tokenAddress: saved.tokenAddress,
    now: () => clock,
    vaultUsdc: wrap(1_500_000_000n),
    escrowUsdc: wrap(40_000_000n),
    limits: wrap({
      minReload: 5_000_000n,
      maxPerReload: 100_000_000n,
      maxPerAccountDay: 250_000_000n,
      maxGlobalDay: 5_000_000_000n,
    }),
    chainNow: wrap(BigInt(Math.floor(clock.getTime() / 1000))),
    usedGlobalDay: async () => {
      rpc++;
      if (failing) throw new Error('rpc down');
      return 1_200_000_000n;
    },
  });
});
afterAll(async () => {
  Object.assign(statusDeps, saved);
  resetStatusCache();
  await t.close();
  await closeRedis();
});

describe('status', () => {
  test('token.address is null while HYVR_TOKEN_ADDRESS is unset, the address once set', async () => {
    expect((await getPublicStatus()).token).toEqual({ address: null });
    resetStatusCache();
    const addr = `0x${'ab12'.repeat(10)}`;
    statusDeps.tokenAddress = () => addr;
    expect((await getPublicStatus()).token).toEqual({ address: addr });
    const res = await call(app, 'status.public', undefined, { type: 'query' });
    expect((data(res) as PublicStatus).token.address).toBe(addr);
  });

  test('bounded rpc calls and stale marker', async () => {
    const s = await getPublicStatus();
    expect(rpc).toBeLessThanOrEqual(6);
    expect(rpc).toBe(5);
    expect(s.pool).toEqual({ vaultUsdc: '1500000000', at: clock.toISOString() });
    expect(s.escrow).toMatchObject({ openUsdc: '40000000', openOrders: 0 });
    expect(s.caps).toEqual({
      perReload: '100000000',
      perAccountDay: '250000000',
      globalDay: '5000000000',
      globalDayLeft: '3800000000',
    });
    expect(s.program).toEqual({ active: 'primary', bin: null, note: '' });
    expect(s.lastRun).toBeNull();
    // cached for 15 s: a second call inside the window makes no RPC call
    clock = new Date(clock.getTime() + 14_000);
    await getPublicStatus();
    expect(rpc).toBe(5);
    // after the cache, a failed read shows the last value with its old time and a stale marker
    const firstAt = s.pool.at;
    clock = new Date(clock.getTime() + 2_000);
    failing = true;
    const s2 = await getPublicStatus();
    expect(rpc).toBeLessThanOrEqual(10);
    expect(s2.pool).toEqual({ vaultUsdc: '1500000000', at: firstAt, stale: true });
    expect(s2.escrow.stale).toBe(true);
    expect(s2.escrow.at).toBe(firstAt);
    expect(s2.caps).toMatchObject({ perReload: '100000000', globalDayLeft: '3800000000', stale: true });
    expect(s2.generatedAt).toBe(clock.toISOString());
    // the refresh itself never exceeds six calls even if every dep is retried per field
    expect(statusDeps.maxRpcPerRefresh).toBe(6);
  });

  test('no personal data', async () => {
    const a = await makeAccount(t.db, 0xabc123);
    await t.db.insert(reloadOrders).values({
      id: 1n,
      accountId: a.id,
      amount: '10000000',
      fee: '50000',
      status: 'open',
      deadline: new Date(Date.now() + 600_000),
    });
    await t.db
      .insert(floats)
      .values({ chain: 'elysium', asset: 'USDC', balance: '900000000', at: new Date() });
    await t.db.insert(epochs).values({ epoch: 3, status: 'posted', scale: '1000000000000000000' });
    await t.db
      .insert(epochRoutes)
      .values({ epoch: 3, route: 'elysium:USDC', usd: '1', units: '1', tx: `0x${'ee'.repeat(32)}` });
    const res = await call(app, 'status.public', undefined, { type: 'query' });
    expect(res.status).toBe(200);
    const s = data<PublicStatus>(res);
    expect(s.escrow.openOrders).toBe(1);
    expect(s.floats).toEqual([
      expect.objectContaining({ chain: 'elysium', asset: 'USDC', balance: '900000000' }),
    ]);
    expect(s.lastRun).toEqual({
      epoch: 3,
      status: 'posted',
      postedTx: `0x${'ee'.repeat(32)}`,
      leavesUrl: '/v1/epochs/3/leaves.json',
    });
    const body = JSON.stringify(res.body);
    expect(body).not.toContain(a.id);
    expect(body.toLowerCase()).not.toContain(a.address.toLowerCase());
    expect(body).not.toMatch(/accountId|account_id|"address":"/);
    // the only 0x strings are the posted tx hash
    expect((body.match(/0x[0-9a-fA-F]+/g) ?? []).every((x) => x.length === 66)).toBe(true);
    expect(res.headers.get('cache-control')).toContain('max-age=15');
    expect((await t.db.select().from(accounts)).length).toBe(1);
  });

  test('BACKLOG 59: a published run is the last run; a later draft or vetoed epoch is not', async () => {
    await t.db.insert(epochs).values({ epoch: 3, status: 'posted' });
    await t.db.insert(epochs).values({ epoch: 4, status: 'published' });
    await t.db
      .insert(epochRoutes)
      .values({ epoch: 4, route: 'elysium:USDC', usd: '1', units: '1', tx: `0x${'ab'.repeat(32)}` });
    await t.db.insert(epochs).values({ epoch: 5, status: 'vetoed' });
    await t.db.insert(epochs).values({ epoch: 6, status: 'draft' });
    const s = await getPublicStatus();
    expect(s.lastRun).toEqual({
      epoch: 4,
      status: 'published',
      postedTx: `0x${'ab'.repeat(32)}`,
      leavesUrl: '/v1/epochs/4/leaves.json',
    });
  });
});

describe('F12: the public status names the card geofence state', () => {
  const realGeoip = { ...geoipSettings };
  const realFailClosed = geoSettings.cardFailClosed;
  afterAll(() => {
    Object.assign(geoipSettings, realGeoip);
    geoSettings.cardFailClosed = realFailClosed;
    resetGeoip();
  });
  test('off with its reason when the database is missing, on with its build date when it is fresh', async () => {
    geoipSettings.mtime = () => {
      throw new Error('ENOENT');
    };
    geoSettings.cardFailClosed = true;
    resetGeoip();
    const off = await call(app, 'status.public', undefined, { type: 'query' });
    expect(data<PublicStatus>(off).geofence).toEqual({ on: false, reason: 'missing', cardsFailClosed: true });

    const builtAt = new Date(clock.getTime() - 3 * 86_400_000);
    geoipSettings.mtime = () => 1;
    geoipSettings.open = () => ({ get: () => null, metadata: { buildEpoch: builtAt } });
    geoSettings.cardFailClosed = false;
    resetGeoip();
    resetStatusCache();
    const on = await getPublicStatus();
    expect(on.geofence).toEqual({ on: true, builtAt: builtAt.toISOString(), cardsFailClosed: false });
  });

  test('card payment counts by state', async () => {
    let n = 0;
    const pay = async (status: string) => {
      const a = await makeAccount(t.db, 900 + ++n);
      await t.db.insert(cardPayments).values({
        accountId: a.id,
        kind: 'issue',
        status,
        amount: '10000000',
        network: 'bsc',
        paymentId: `pay_status_${n}`,
        payAddress: '0x1234567890abcdef1234567890abcdef12345678',
        payAmount: '10',
        invoiceExpiresAt: clock,
      });
    };
    for (const s of ['invoiced', 'invoiced', 'review', 'done', 'done', 'done', 'expired']) await pay(s);
    const s = await getPublicStatus();
    expect(s.cardPayments).toEqual({
      invoiced: 2,
      deposited: 0,
      processing: 0,
      done: 3,
      expired: 1,
      refunded: 0,
      review: 1,
    });
    // aggregate counts only: no payment, invoice or account id in the answer
    expect(JSON.stringify(s)).not.toContain('pay_status_');
  });
});
