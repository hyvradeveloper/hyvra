import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { eq } from 'drizzle-orm';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { createSiweMessage } from 'viem/siwe';
import { setupTestDb, type TestDb } from '../../../test/db-setup';
import { type Call, call, data, freshIp, signIn, testApp } from '../../api/testing';
import { passkeys, sessions } from '../../db/schema';
import { closeRedis } from '../../lib/redis';
import { setAccountsDeps } from '../accounts/service';
import { softAuthenticator } from '../accounts/testkit';
import { SESSION_SECONDS, SIWE_STATEMENT, settings } from './constants';

let t: TestDb;
const app = testApp();
const ADDR = '0x00000000000000000000000000000000000b0b00';

beforeAll(async () => {
  t = await setupTestDb();
  setAccountsDeps({ client: { readContract: async () => ADDR } as never, chainId: 99901 });
});
beforeEach(async () => {
  await t.reset();
});
afterAll(async () => {
  setAccountsDeps(undefined);
  await t.close();
  await closeRedis();
});

const cookieOf = (c: Call) => (c.headers.get('set-cookie') ?? '').split(';')[0] ?? '';

/** Registers a soft passkey through the API and returns it. */
async function registered() {
  const ip = freshIp();
  const opts = data<{ challenge: string }>(await call(app, 'account.registerOptions', {}, { ip }));
  const auth = softAuthenticator();
  const reg = await call(app, 'account.register', auth.register(opts.challenge), { ip });
  expect(reg.status).toBe(200);
  return auth;
}

async function login(auth: ReturnType<typeof softAuthenticator>, cookie?: string) {
  const opts = data<{ challenge: string }>(await call(app, 'auth.loginOptions', {}));
  const assertion = auth.assert(opts.challenge);
  return { res: await call(app, 'auth.login', { assertion }, { cookie }), assertion };
}

describe('passkey login', () => {
  test('login ok', async () => {
    const auth = await registered();
    const { res } = await login(auth);
    expect(res.status).toBe(200);
    expect(data<{ address: string }>(res).address.toLowerCase()).toBe(ADDR);
    const me = await call(app, 'auth.me', undefined, { type: 'query', cookie: cookieOf(res) });
    expect(me.status).toBe(200);
    expect(data<{ address: string; tier: number; frozen: boolean }>(me)).toMatchObject({
      tier: 0,
      frozen: false,
    });
    // the counter moved forward
    const [pk] = await t.db.select().from(passkeys);
    expect(pk?.counter).toBe(1);
  });

  test('counter rollback refused', async () => {
    const auth = await registered();
    expect((await login(auth)).res.status).toBe(200);
    // the stored counter is ahead of what this authenticator will send next (a cloned key)
    await t.db.update(passkeys).set({ counter: 1000 });
    const { res } = await login(auth);
    expect(res.status).toBe(401);
    expect(res.headers.get('set-cookie')).toBeNull();
    const [pk] = await t.db.select().from(passkeys);
    expect(pk?.counter).toBe(1000);
  });

  test('challenge replay refused', async () => {
    const auth = await registered();
    const { res, assertion } = await login(auth);
    expect(res.status).toBe(200);
    const again = await call(app, 'auth.login', { assertion });
    expect(again.status).toBe(401);
    // a made-up challenge is refused too
    const forged = await call(app, 'auth.login', { assertion: auth.assert('A'.repeat(43)) });
    expect(forged.status).toBe(401);
  });

  test('logout revokes session', async () => {
    const auth = await registered();
    const first = await login(auth);
    const setCookie = first.res.headers.get('set-cookie') ?? '';
    expect(setCookie).toContain('HttpOnly');
    expect(setCookie).toContain('SameSite=Lax');
    expect(setCookie).toContain(`Max-Age=${SESSION_SECONDS}`);
    expect(SESSION_SECONDS).toBe(12 * 3600);
    expect(setCookie).not.toContain('Secure'); // COOKIE_SECURE=false here; production config requires true
    const c1 = cookieOf(first.res);
    // rotation: logging in again from this browser revokes the old session
    const second = await login(auth, c1);
    const c2 = cookieOf(second.res);
    expect(c2).not.toBe(c1);
    expect((await call(app, 'auth.me', undefined, { type: 'query', cookie: c1 })).status).toBe(401);
    expect((await call(app, 'auth.me', undefined, { type: 'query', cookie: c2 })).status).toBe(200);
    const out = await call(app, 'auth.logout', undefined, { cookie: c2 });
    expect(out.status).toBe(200);
    expect(out.headers.get('set-cookie')).toContain('Max-Age=0');
    expect((await call(app, 'auth.me', undefined, { type: 'query', cookie: c2 })).status).toBe(401);
    expect(await t.db.select().from(sessions)).toHaveLength(0);
  });
});

describe('admin SIWE', () => {
  const key = generatePrivateKey();
  const admin = privateKeyToAccount(key);
  const before = {
    ...settings,
    adminAddresses: [...settings.adminAddresses],
    siweDomains: [...settings.siweDomains],
  };
  beforeAll(() => {
    settings.adminAddresses = [admin.address.toLowerCase()];
    settings.siweDomains = ['localhost:7000'];
  });
  afterAll(() => Object.assign(settings, before));

  const signedMessage = async (nonce: string, signer = admin) => {
    const message = createSiweMessage({
      domain: 'localhost:7000',
      address: signer.address,
      statement: SIWE_STATEMENT,
      uri: 'http://localhost:7000',
      version: '1',
      chainId: settings.chainId,
      nonce,
      issuedAt: new Date(),
    });
    return { message, signature: await signer.signMessage({ message }) };
  };

  test('admin signs in once per nonce; others refused', async () => {
    const { nonce } = data<{ nonce: string }>(await call(app, 'auth.siweNonce', undefined));
    const body = await signedMessage(nonce);
    const ok = await call(app, 'auth.adminSiwe', body);
    expect(ok.status).toBe(200);
    const [row] = await t.db.select().from(sessions).where(eq(sessions.kind, 'admin'));
    expect(row?.address).toBe(admin.address.toLowerCase());
    expect(row?.accountId).toBeNull();
    expect((await call(app, 'auth.adminSiwe', body)).status).toBe(401); // nonce replay
    const other = privateKeyToAccount(generatePrivateKey());
    const n2 = data<{ nonce: string }>(await call(app, 'auth.siweNonce', undefined)).nonce;
    expect((await call(app, 'auth.adminSiwe', await signedMessage(n2, other))).status).toBe(401);
    // an admin session is not a user session
    expect((await call(app, 'auth.me', undefined, { type: 'query', cookie: cookieOf(ok) })).status).toBe(401);
  });
});

describe('auth.session (BACKLOG 71.9)', () => {
  test('signed out is a 200 signedIn false (no 401 for the browser to log); signed in carries me', async () => {
    const anon = await call(app, 'auth.session', undefined, { type: 'query' });
    expect(anon.status).toBe(200);
    expect(data(anon)).toEqual({ signedIn: false, me: null });
    const bogus = await call(app, 'auth.session', undefined, { type: 'query', cookie: 'hyvra_session=nope' });
    expect([bogus.status, data(bogus)]).toEqual([200, { signedIn: false, me: null }]);
    const u = await signIn(t.db);
    const r = await call(app, 'auth.session', undefined, { type: 'query', cookie: u.cookie });
    const me = await call(app, 'auth.me', undefined, { type: 'query', cookie: u.cookie });
    expect(data(r)).toEqual({ signedIn: true, me: data(me) });
    // auth.me keeps its 401 for other callers
    expect((await call(app, 'auth.me', undefined, { type: 'query' })).status).toBe(401);
  });
});
