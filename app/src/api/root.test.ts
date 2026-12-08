import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test';
import { fetchRequestHandler } from '@trpc/server/adapters/fetch';
import { setupTestDb, type TestDb } from '../../test/db-setup';
import { accounts, reloadOrders } from '../db/schema';
import { closeRedis } from '../lib/redis';
import { appRouter, type ChainOrder, ROUTE_AUTH, reloadDeps } from './root';
import { call, data, freshIp, ORIGIN, signIn, testApp } from './testing';
import { type Ctx, publicProcedure, t as trpc } from './trpc';

let t: TestDb;
const app = testApp();
const realRead = reloadDeps.readOrder;

beforeAll(async () => {
  t = await setupTestDb();
  await t.reset();
});
afterEach(() => {
  reloadDeps.readOrder = realRead;
});
afterAll(async () => {
  await t.close();
  await closeRedis();
});

type ProcDef = { _def: { type: 'query' | 'mutation' | 'subscription' } };
const procedures = () => appRouter._def.procedures as unknown as Record<string, ProcDef>;

describe('route auth', () => {
  test('route auth table covers every procedure', async () => {
    const paths = Object.keys(procedures()).sort();
    expect(paths.length).toBeGreaterThan(5);
    expect(paths).toEqual(Object.keys(ROUTE_AUTH).sort());
    const user = await signIn(t.db);
    const stale = await signIn(t.db, { fresh: false });
    for (const path of paths) {
      const level = ROUTE_AUTH[path];
      const type = procedures()[path]?._def.type === 'query' ? 'query' : 'mutation';
      if (level === 'public') continue;
      // default deny: no session is 401 whatever the input
      const anon = await call(app, path, {}, { type });
      expect([path, anon.status]).toEqual([path, 401]);
      if (level === 'admin') {
        const asUser = await call(app, path, {}, { type, cookie: user.cookie });
        expect([path, asUser.status]).toEqual([path, 403]);
      }
      if (level === 'fresh') {
        const notFresh = await call(app, path, {}, { type, cookie: stale.cookie });
        expect([path, notFresh.status]).toEqual([path, 403]);
      }
    }
    const admin = await signIn(t.db, { kind: 'admin' });
    // an admin address that is not in ADMIN_ADDRESSES is refused even with an admin-kind session row
    expect(
      (await call(app, 'admin.indexerStatus', undefined, { type: 'query', cookie: admin.cookie })).status,
    ).toBe(401);
  });
});

describe('limits', () => {
  test('burst returns 429', async () => {
    // auth: 10/min per IP /64
    const net = `2001:db8:${Math.floor(Math.random() * 0xffff).toString(16)}:77`;
    const authCodes: number[] = [];
    for (let i = 0; i < 11; i++)
      authCodes.push((await call(app, 'auth.loginOptions', {}, { ip: `${net}::${i + 1}` })).status);
    expect(authCodes.slice(0, 10)).toEqual(Array(10).fill(200));
    expect(authCodes[10]).toBe(429);
    // writes: 30/min per account, whatever the IP
    const user = await signIn(t.db);
    const writeCodes: number[] = [];
    for (let i = 0; i < 31; i++)
      writeCodes.push((await call(app, 'auth.loginOptions', {}, { cookie: user.cookie })).status);
    expect(writeCodes.slice(0, 30)).toEqual(Array(30).fill(200));
    expect(writeCodes[30]).toBe(429);
    // global: 300/min per IP /64
    const ip = freshIp();
    const codes: number[] = [];
    for (let i = 0; i < 301; i++)
      codes.push((await call(app, 'auth.me', undefined, { type: 'query', ip })).status);
    expect(codes.slice(0, 300).every((c) => c === 401)).toBe(true);
    expect(codes[300]).toBe(429);
  });
});

describe('origin and errors', () => {
  test('foreign origin mutation refused', async () => {
    expect((await call(app, 'auth.loginOptions', {}, { origin: 'https://evil.example' })).status).toBe(403);
    expect((await call(app, 'auth.loginOptions', {}, { origin: null })).status).toBe(403);
    expect((await call(app, 'auth.loginOptions', {})).status).toBe(200);
    // CORS: a foreign origin gets no allow-origin header; a listed one does
    const pre = (origin: string) =>
      app.request('/trpc/auth.loginOptions', {
        method: 'OPTIONS',
        headers: { origin, 'access-control-request-method': 'POST' },
      });
    expect((await pre('https://evil.example')).headers.get('access-control-allow-origin')).toBeNull();
    expect((await pre(ORIGIN)).headers.get('access-control-allow-origin')).toBe(ORIGIN);
  });

  test('internal error is generic', async () => {
    const leak = 'select * from sessions where token = 1 -- https://rpc.example.invalid/v1/SECRETKEY';
    const router = trpc.router({
      boom: publicProcedure.query(() => {
        throw new Error(leak);
      }),
    });
    const res = await fetchRequestHandler({
      endpoint: '/trpc',
      req: new Request('http://x/trpc/boom'),
      router,
      createContext: (): Ctx => ({
        ip: '1.1.1.1',
        ipBucket: '1.1.1.1',
        session: null,
        sessionToken: null,
        requestId: 'r',
        userAgent: null,
        resHeaders: new Headers(),
      }),
    });
    expect(res.status).toBe(500);
    const text = await res.text();
    expect(text).toContain('Internal server error');
    for (const bad of ['SECRETKEY', 'select', 'rpc.example', 'stack', '.ts:'])
      expect(text).not.toContain(bad);
    // an RPC failure inside a real procedure is a deliberate public message, never the URL
    const user = await signIn(t.db);
    reloadDeps.readOrder = async () => {
      throw new Error('fetch failed https://rpc.example.invalid/SECRETKEY');
    };
    const r = await call(app, 'reload.status', { id: '1' }, { type: 'query', cookie: user.cookie });
    expect(r.status).toBe(502);
    expect(JSON.stringify(r.body)).not.toContain('SECRETKEY');
  });
});

describe('reload status by orderRef (BACKLOG 71.2)', () => {
  test('the orderRef from reload.build resolves through the index; pending until indexed', async () => {
    const user = await signIn(t.db);
    const other = await signIn(t.db);
    const ref = `0x${'5a'.repeat(32)}`;
    const realRef = reloadDeps.refOf;
    reloadDeps.refOf = async (id) => (id === 21n ? (ref as `0x${string}`) : null);
    try {
      // not indexed yet: pending, never an error the poll would log
      const r0 = await call(app, 'reload.status', { orderId: ref }, { type: 'query', cookie: user.cookie });
      expect(data(r0)).toEqual({ id: null, status: 'open', source: 'index' });
      await t.db.insert(reloadOrders).values({
        id: 21n,
        accountId: user.accountId as string,
        amount: '10000000',
        fee: '50000',
        status: 'filled',
        deadline: new Date(),
      });
      for (const input of [
        { orderId: ref },
        { orderRef: ref },
        { orderRef: ref.toUpperCase().replace('0X', '0x') },
      ]) {
        const r = await call(app, 'reload.status', input, { type: 'query', cookie: user.cookie });
        expect(data(r)).toEqual({ id: '21', status: 'filled', source: 'index' });
      }
      // the numeric id still works
      const r2 = await call(app, 'reload.status', { orderId: '21' }, { type: 'query', cookie: user.cookie });
      expect(data(r2)).toEqual({ id: '21', status: 'filled', source: 'index' });
      // another account's session never resolves the ref to this order
      const r3 = await call(app, 'reload.status', { orderRef: ref }, { type: 'query', cookie: other.cookie });
      expect(data(r3)).toEqual({ id: null, status: 'open', source: 'index' });
      // garbage is a validation error
      const r4 = await call(
        app,
        'reload.status',
        { orderRef: '0x12' },
        { type: 'query', cookie: user.cookie },
      );
      expect(r4.status).toBe(400);
    } finally {
      reloadDeps.refOf = realRef;
    }
  });
});

describe('reload status', () => {
  test('reload status falls back to chain when index lags', async () => {
    const user = await signIn(t.db);
    const order = (status: number, account = user.address): ChainOrder => ({
      account: account as `0x${string}`,
      status,
      amount: 10_000_000n,
      fee: 50_000n,
      deadline: 0n,
    });
    // the indexer has not seen order 7 at all: the escrow answers
    reloadDeps.readOrder = async () => order(2);
    const r1 = await call(app, 'reload.status', { id: '7' }, { type: 'query', cookie: user.cookie });
    expect(data(r1)).toEqual({ id: '7', status: 'filled', source: 'chain' });
    // the index still says open, the chain already refunded
    await t.db.insert(reloadOrders).values({
      id: 8n,
      accountId: user.accountId as string,
      amount: '10000000',
      fee: '50000',
      status: 'open',
      deadline: new Date(),
    });
    reloadDeps.readOrder = async () => order(3);
    const r2 = await call(app, 'reload.status', { id: '8' }, { type: 'query', cookie: user.cookie });
    expect(data(r2)).toEqual({ id: '8', status: 'refunded', source: 'chain' });
    // someone else's order is not found
    reloadDeps.readOrder = async () => order(1, '0x000000000000000000000000000000000000dead');
    const r3 = await call(app, 'reload.status', { id: '9' }, { type: 'query', cookie: user.cookie });
    expect(r3.status).toBe(404);
    // a settled order in the index answers without a chain read
    await t.db.update(reloadOrders).set({ status: 'filled' });
    reloadDeps.readOrder = async () => {
      throw new Error('no chain read expected');
    };
    const r4 = await call(app, 'reload.status', { id: '8' }, { type: 'query', cookie: user.cookie });
    expect(data(r4)).toEqual({ id: '8', status: 'filled', source: 'index' });
    expect(await t.db.select().from(accounts)).not.toHaveLength(0);
  });
});
