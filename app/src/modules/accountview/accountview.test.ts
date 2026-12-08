import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { eq } from 'drizzle-orm';
import { decodeFunctionData } from 'viem';
import { setupTestDb, type TestDb } from '../../../test/db-setup';
import { call, data, signIn, testApp } from '../../api/testing';
import { accounts, reloadOrders } from '../../db/schema';
import { closeRedis } from '../../lib/redis';
import { reloadEscrowAbi } from '../../shared/abi';
import { fakeEscrow } from '../cards/testkit';
import { setEscrow } from '../reload/escrow';
import { accountViewDeps } from './service';

let t: TestDb;
const app = testApp();
let f: ReturnType<typeof fakeEscrow>;
const saved = { ...accountViewDeps };
let prepared: Array<{ to: string; data: `0x${string}` }[]> = [];

beforeAll(async () => {
  t = await setupTestDb();
  accountViewDeps.usdcBalance = async () => 12_345_678n;
  accountViewDeps.hypeBalance = async () => 2_500_000_000_000_000_000n;
  accountViewDeps.prepare = (async (_id: string, calls: Array<{ to: string; data: `0x${string}` }>) => {
    prepared.push(calls);
    return {
      id: crypto.randomUUID(),
      userOp: {},
      hash: `0x${'34'.repeat(32)}`,
      challenge: 'c',
      sponsored: true,
    };
  }) as unknown as typeof accountViewDeps.prepare;
});
beforeEach(async () => {
  await t.reset();
  prepared = [];
  f = fakeEscrow();
  setEscrow(f.e);
});
afterEach(() => setEscrow(undefined));
afterAll(async () => {
  Object.assign(accountViewDeps, saved);
  await t.close();
  await closeRedis();
});

describe('account.get', () => {
  test('answers for the session account only, balances as raw strings', async () => {
    const a = await signIn(t.db);
    const b = await signIn(t.db);
    await t.db
      .update(accounts)
      .set({ number: '10000428', tier: 2, frozen: true })
      .where(eq(accounts.id, a.accountId as string));
    const r = await call(app, 'account.get', { accountId: b.accountId }, { type: 'query', cookie: a.cookie });
    expect(r.status).toBe(200);
    const v = data<{
      address: string;
      number: string;
      tier: number;
      frozen: boolean;
      balances: Record<string, { asset: string; raw: string; decimals: number }>;
    }>(r);
    expect(v.address.toLowerCase()).toBe(a.address);
    expect(v).toMatchObject({ number: '10000428', tier: 2, frozen: true });
    expect(v.balances.USDC).toMatchObject({ asset: 'USDC', raw: '12345678', decimals: 6 });
    expect(v.balances.HYPE).toMatchObject({ asset: 'HYPE', raw: '2500000000000000000', decimals: 18 });
    expect((await call(app, 'account.get', undefined, { type: 'query' })).status).toBe(401);
  });

  test('a chain read failure is an upstream error, never zero', async () => {
    const a = await signIn(t.db);
    const real = accountViewDeps.usdcBalance;
    accountViewDeps.usdcBalance = async () => {
      throw new Error('rpc down');
    };
    const r = await call(app, 'account.get', undefined, { type: 'query', cookie: a.cookie });
    accountViewDeps.usdcBalance = real;
    expect(r.status).toBe(502);
  });
});

describe('reload.refund', () => {
  const open = (address: string, id = 0) =>
    f.open(address as `0x${string}`, `0x${'0'.repeat(63)}${id}`, 20_000_000n);

  test('after the deadline: builds refund(id) for the own order', async () => {
    const a = await signIn(t.db);
    const id = open(a.address);
    f.state.now += 901n;
    const r = await call(app, 'reload.refund', { orderId: id.toString() }, { cookie: a.cookie });
    expect(r.status).toBe(200);
    expect(data<{ prepId: string; hash: string }>(r).hash).toBe(`0x${'34'.repeat(32)}`);
    const [only] = prepared[0] ?? [];
    expect(prepared).toHaveLength(1);
    expect(only?.to).toBe(f.e.address);
    const d = decodeFunctionData({ abi: reloadEscrowAbi, data: only?.data as `0x${string}` });
    expect([d.functionName, d.args?.[0]]).toEqual(['refund', id]);
  });

  test('at exactly the deadline is allowed (the contract refuses only before it)', async () => {
    const a = await signIn(t.db);
    const id = open(a.address);
    f.state.now += 900n;
    expect((await call(app, 'reload.refund', { orderId: id.toString() }, { cookie: a.cookie })).status).toBe(
      200,
    );
  });

  test('before the deadline: refused, nothing built', async () => {
    const a = await signIn(t.db);
    const id = open(a.address);
    f.state.now += 899n;
    const r = await call(app, 'reload.refund', { orderId: id.toString() }, { cookie: a.cookie });
    expect(r.status).toBe(409);
    expect(prepared).toHaveLength(0);
  });

  test("another account's order and a missing order look the same: not found", async () => {
    const a = await signIn(t.db);
    const b = await signIn(t.db);
    const id = open(a.address);
    f.state.now += 5_000n;
    const other = await call(app, 'reload.refund', { orderId: id.toString() }, { cookie: b.cookie });
    const none = await call(app, 'reload.refund', { orderId: '999' }, { cookie: b.cookie });
    expect([other.status, none.status]).toEqual([404, 404]);
    expect(prepared).toHaveLength(0);
  });

  test('BACKLOG 71.2: the site sends the orderRef from reload.build; it resolves to its own order only', async () => {
    const a = await signIn(t.db);
    const b = await signIn(t.db);
    const id = open(a.address);
    await t.db.insert(reloadOrders).values({
      id,
      accountId: a.accountId as string,
      amount: '20000000',
      fee: '0',
      status: 'open',
      deadline: new Date(),
    });
    const ref = f.state.refs.get(id) as string;
    f.state.now += 5_000n;
    // as orderRef, and as the orderId field the site used to fill with the ref
    for (const input of [{ orderRef: ref }, { orderId: ref }]) {
      const r = await call(app, 'reload.refund', input, { cookie: a.cookie });
      expect(r.status).toBe(200);
    }
    const d = decodeFunctionData({ abi: reloadEscrowAbi, data: prepared[0]?.[0]?.data as `0x${string}` });
    expect([d.functionName, d.args?.[0]]).toEqual(['refund', id]);
    // another account holding the ref finds nothing; an unknown ref finds nothing
    expect((await call(app, 'reload.refund', { orderRef: ref }, { cookie: b.cookie })).status).toBe(404);
    expect(
      (await call(app, 'reload.refund', { orderRef: `0x${'ab'.repeat(32)}` }, { cookie: a.cookie })).status,
    ).toBe(404);
    expect(prepared).toHaveLength(2);
  });

  test('a settled order is refused', async () => {
    const a = await signIn(t.db);
    const id = open(a.address);
    const o = f.state.orders.get(id);
    if (o) o.status = 3;
    f.state.now += 5_000n;
    expect((await call(app, 'reload.refund', { orderId: id.toString() }, { cookie: a.cookie })).status).toBe(
      409,
    );
  });

  test('needs a session and an Origin', async () => {
    expect((await call(app, 'reload.refund', { orderId: '1' })).status).toBe(401);
  });
});
