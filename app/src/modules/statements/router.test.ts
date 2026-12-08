import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { setupTestDb, type TestDb } from '../../../test/db-setup';
import { call, data, signIn, testApp } from '../../api/testing';
import { accountTransfers } from '../../db/schema';
import { closeRedis } from '../../lib/redis';
import { addr } from '../risk/testkit';

let t: TestDb;
const app = testApp();
beforeAll(async () => {
  t = await setupTestDb();
});
beforeEach(() => t.reset());
afterAll(async () => {
  await t.close();
  await closeRedis();
});

const transfer = (accountId: string, hash: string, amount: string, at: Date) => ({
  chainId: 99901,
  txHash: hash,
  logIndex: 0,
  accountId,
  kind: 'fund_in',
  counterparty: addr(9),
  amount,
  blockNumber: 1,
  at,
});

describe('statements router', () => {
  test('router.test.ts: no cross-account statement', async () => {
    const a = await signIn(t.db);
    const b = await signIn(t.db);
    const at = new Date(Date.now() - 3600_000);
    await t.db
      .insert(accountTransfers)
      .values([
        transfer(a.accountId as string, '0xa1', '1000000', at),
        transfer(b.accountId as string, '0xb1', '2000000', at),
      ]);
    const range = { from: new Date(Date.now() - 86_400_000).toISOString(), to: new Date().toISOString() };
    for (const p of ['statements.range', 'statements.csv', 'statements.list'])
      expect(
        (await call(app, p, p === 'statements.list' ? undefined : range, { type: 'query' })).status,
      ).toBe(401);
    // B asks with A's id in the input: the id is ignored, the session decides
    const r = await call(
      app,
      'statements.range',
      { ...range, accountId: a.accountId },
      { type: 'query', cookie: b.cookie },
    );
    expect(r.status).toBe(200);
    const s = data<{ rows: Array<{ ref: string; amount: string }>; totals: Record<string, string> }>(r);
    expect(s.rows.map((x) => x.ref)).toEqual(['0xb1:0']);
    expect(s.totals).toEqual({ USDC: '2' });
    const list = data<Array<{ id: string; category: string; amount: { raw: string; decimals: number } }>>(
      await call(app, 'statements.list', undefined, { type: 'query', cookie: a.cookie }),
    );
    expect(list).toHaveLength(1);
    expect(list[0]?.category).toBe('Funding');
    expect(list[0]?.amount).toMatchObject({ asset: 'USDC', raw: '1000000', decimals: 6 });
    const csv = data<{ csv: string }>(
      await call(app, 'statements.csv', undefined, { type: 'query', cookie: a.cookie }),
    );
    expect(csv.csv).toContain('0xa1:0');
    expect(csv.csv).not.toContain('0xb1');
    const month = new Date(at);
    const m = data<{ rows: unknown[] }>(
      await call(
        app,
        'statements.month',
        { year: month.getUTCFullYear(), month: month.getUTCMonth() + 1 },
        { type: 'query', cookie: b.cookie },
      ),
    );
    expect(m.rows).toHaveLength(1);
    // GET /statements.csv: text/csv for the session's account only; 401 without a session
    expect((await app.request('/statements.csv')).status).toBe(401);
    const res = await app.request(
      `/statements.csv?from=${encodeURIComponent(range.from)}&to=${encodeURIComponent(range.to)}`,
      {
        headers: { cookie: b.cookie },
      },
    );
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toContain('text/csv');
    const body = await res.text();
    expect(body).toContain('0xb1:0');
    expect(body).not.toContain('0xa1');
    // a range over 366 days is refused
    const long = await call(
      app,
      'statements.range',
      { from: '2024-01-01T00:00:00Z', to: '2026-01-01T00:00:00Z' },
      { type: 'query', cookie: a.cookie },
    );
    expect(long.status).toBe(400);
  });
});
