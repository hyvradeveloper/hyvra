import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { eq } from 'drizzle-orm';
import { setupTestDb, type TestDb } from '../../../test/db-setup';
import { call, data, signIn, testApp } from '../../api/testing';
import { accounts } from '../../db/schema';
import { closeRedis } from '../../lib/redis';
import { setAccountsDeps } from './service';
import { softAuthenticator } from './testkit';

let t: TestDb;
const ADDR = '0x00000000000000000000000000000000000a11ce';
const app = testApp();
const rand = () => Math.floor(Math.random() * 0xffff).toString(16);
const post = async (path: string, body: unknown, headers: Record<string, string>) => {
  const c = await call(app, path, body, { ip: headers['x-forwarded-for'], cookie: headers.cookie });
  return { status: c.status, json: async () => (c.status === 200 ? data(c) : c.body) };
};

beforeAll(async () => {
  t = await setupTestDb();
  await t.reset();
  setAccountsDeps({ client: { readContract: async () => ADDR } as never, chainId: 99901 });
});
afterAll(async () => {
  setAccountsDeps(undefined);
  await t.close();
  await closeRedis();
});

describe('account router', () => {
  test('registerOptions then register returns the factory address; replay refused', async () => {
    const ip = { 'x-forwarded-for': `2001:db8:${rand()}:${rand()}::1` };
    const res = await post('account.registerOptions', {}, ip);
    expect(res.status).toBe(200);
    const opts = (await res.json()) as {
      challenge: string;
      pubKeyCredParams: { alg: number; type: string }[];
    };
    expect(opts.challenge.length).toBeGreaterThan(20);
    expect(opts.pubKeyCredParams).toEqual([{ alg: -7, type: 'public-key' }]);
    const auth = softAuthenticator();
    const resp = auth.register(opts.challenge);
    const reg = await post('account.register', resp, ip);
    expect(reg.status).toBe(200);
    const body = (await reg.json()) as { accountId: string; address: string };
    expect(body.address.toLowerCase()).toBe(ADDR);
    // the spec accounts row shares the passkey row's id
    const [acct] = await t.db.select().from(accounts).where(eq(accounts.id, body.accountId));
    expect(acct?.address).toBe(ADDR);
    const again = await post('account.register', resp, ip);
    expect(again.status).toBe(400);
    // prepare needs a session
    const anon = await post('account.prepare', { calls: [{ to: ADDR }], purpose: 'reload' }, ip);
    expect(anon.status).toBe(401);
  });

  test('a client cannot prepare with purpose card_pay', async () => {
    const user = await signIn(t.db);
    const headers = { cookie: user.cookie, 'x-forwarded-for': `2001:db8:${rand()}:${rand()}::1` };
    const r = await post('account.prepare', { calls: [{ to: ADDR }], purpose: 'card_pay' }, headers);
    expect(r.status).toBe(400);
  });

  test('burst returns 429', async () => {
    // register*: 10/min per IP /64 (two addresses in one /64 share the bucket)
    const net = `2001:db8:${rand()}:${rand()}`;
    const codes: number[] = [];
    for (let i = 0; i < 11; i++)
      codes.push(
        (await post('account.registerOptions', {}, { 'x-forwarded-for': `${net}::${i + 1}` })).status,
      );
    expect(codes.slice(0, 10).every((c) => c === 200)).toBe(true);
    expect(codes[10]).toBe(429);
    // prepare: 30/min per account
    const user = await signIn(t.db);
    const pc: number[] = [];
    for (let i = 0; i < 31; i++)
      pc.push(
        (
          await post(
            'account.prepare',
            {},
            { cookie: user.cookie, 'x-forwarded-for': `2001:db8:${rand()}:${rand()}::${i}` },
          )
        ).status,
      );
    expect(pc.slice(0, 30).every((c) => c === 400)).toBe(true);
    expect(pc[30]).toBe(429);
    // prepare: 60/min per IP /64 (61 different accounts)
    const net2 = `2001:db8:${rand()}:${rand()}`;
    const ic: number[] = [];
    for (let i = 0; i < 61; i++) {
      const u = await signIn(t.db);
      ic.push(
        (await post('account.prepare', {}, { cookie: u.cookie, 'x-forwarded-for': `${net2}::${i + 1}` }))
          .status,
      );
    }
    expect(ic.slice(0, 60).every((c) => c === 400)).toBe(true);
    expect(ic[60]).toBe(429);
  });
});
