import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { eq } from 'drizzle-orm';
import { type Address, decodeFunctionData, erc20Abi, type Hex, zeroAddress } from 'viem';
import { setupTestDb, type TestDb } from '../../../test/db-setup';
import { call, data, freshIp, signIn, testApp } from '../../api/testing';
import { accounts, passkeys } from '../../db/schema';
import { closeRedis } from '../../lib/redis';
import { type Bundler, NotSponsoredError } from '../accounts/bundler';
import { setAccountsDeps } from '../accounts/service';
import { softAuthenticator } from '../accounts/testkit';
import { uncompressedKey } from '../accounts/webauthn';
import { screeningDeps } from '../risk/screening';
import { addr, makeAccount } from '../risk/testkit';
import { numberDeps } from './numbers';
import { buildPay, maskAddress, payDeps } from './pay';

let t: TestDb;
const app = testApp();
const savedNum = { ...numberDeps };
const savedPay = { ...payDeps };
const savedExploit = screeningDeps.exploit;
const owners = new Map<string, Address>();
let balance = 100_000_000n;
const prepared: Array<{ calls: unknown; purpose: string }> = [];

beforeAll(async () => {
  t = await setupTestDb();
});
beforeEach(async () => {
  await t.reset();
  owners.clear();
  prepared.length = 0;
  balance = 100_000_000n;
  Object.assign(numberDeps, {
    accountOf: async (n: string) => owners.get(n) ?? zeroAddress,
    prepare: async (_id: string, calls: unknown, opts: { purpose: string }) => {
      prepared.push({ calls, purpose: opts.purpose });
      return {
        id: crypto.randomUUID(),
        userOp: {} as never,
        hash: `0x${'11'.repeat(32)}` as Hex,
        challenge: 'c',
        sponsored: true,
      };
    },
  });
  Object.assign(payDeps, { usdcBalance: async () => balance });
});
afterEach(() => {
  Object.assign(numberDeps, savedNum);
  Object.assign(payDeps, savedPay);
  screeningDeps.exploit = savedExploit;
  setAccountsDeps(undefined);
});
afterAll(async () => {
  await t.close();
  await closeRedis();
});

describe('pay', () => {
  test('pay.test.ts: lookup rate limited and masked (API-1)', async () => {
    const payee = await makeAccount(t.db, 0xabcdef1234);
    owners.set('12345678', addr(0xabcdef1234));
    expect((await call(app, 'pay.lookup', { number: '12345678' }, { type: 'query' })).status).toBe(401);
    const u = await signIn(t.db);
    const r = await call(
      app,
      'pay.lookup',
      { number: 'HYVRA-12345678' },
      { type: 'query', cookie: u.cookie },
    );
    expect(r.status).toBe(200);
    const body = data<{ found: boolean; number: string; display: string }>(r);
    expect(body as unknown).toEqual({
      number: 'HYVRA-12345678',
      found: true,
      display: maskAddress(payee.address),
    });
    expect(body.display).toMatch(/^0x[0-9a-f]{2}…[0-9a-f]{4}$/);
    expect(JSON.stringify(r.body).toLowerCase()).not.toContain(payee.address.slice(2, 30));
    const miss = data<{ found: boolean }>(
      await call(app, 'pay.lookup', { number: '87654321' }, { type: 'query', cookie: u.cookie }),
    );
    expect(miss as unknown).toEqual({ number: '87654321', found: false });
    // a number registered by an address that is not a Hyvra account is not payable
    owners.set('23456789', addr(0x777));
    expect(
      data<{ found: boolean }>(
        await call(app, 'pay.lookup', { number: '23456789' }, { type: 'query', cookie: u.cookie }),
      ).found,
    ).toBe(false);
    // 20 per minute per account (3 used), from different IPs
    let last = 0;
    for (let i = 0; i < 18; i++)
      last = (await call(app, 'pay.lookup', { number: '12345678' }, { type: 'query', cookie: u.cookie }))
        .status;
    expect(last).toBe(429);
    // 60 per minute per IP /64, across accounts
    const ip = freshIp();
    const statuses: number[] = [];
    for (let k = 0; k < 4; k++) {
      const v = await signIn(t.db);
      for (let i = 0; i < 16; i++)
        statuses.push(
          (await call(app, 'pay.lookup', { number: '12345678' }, { type: 'query', cookie: v.cookie, ip }))
            .status,
        );
    }
    expect(statuses.slice(0, 60).every((s) => s === 200)).toBe(true);
    expect(statuses.slice(60)).toEqual([429, 429, 429, 429]);
  });

  test('pay.build sends USDC.transfer to the registered owner, under purpose pay', async () => {
    await makeAccount(t.db, 0xb0b);
    owners.set('12345678', addr(0xb0b));
    const u = await signIn(t.db);
    const r = await call(
      app,
      'pay.build',
      { number: 'HYVRA-12345678', amount: '12340000' },
      { cookie: u.cookie },
    );
    expect(r.status).toBe(200);
    const out = data<{
      prepId: string;
      recipient: { display: string };
      challenge: string;
      sponsored: boolean;
    }>(r);
    expect(out.recipient.display).toBe(maskAddress(addr(0xb0b)));
    expect(prepared[0]?.purpose).toBe('pay');
    const [c] = (prepared[0] as { calls: unknown }).calls as Array<{ to: Address; data: Hex; value: bigint }>;
    expect(c?.to?.toLowerCase()).toBe(payDeps.usdc().toLowerCase());
    const d = decodeFunctionData({ abi: erc20Abi, data: c?.data as Hex });
    expect(d.functionName).toBe('transfer');
    expect((d.args[0] as string).toLowerCase()).toBe(addr(0xb0b));
    expect(d.args[1]).toBe(12_340_000n);
  });

  const cases: Array<[string, (ctx: { payer: string }) => Promise<[string, bigint]>, string]> = [
    ['amount 0', async () => ['12345678', 0n], 'above zero'],
    ['above balance', async () => ['12345678', 100_000_001n], 'balance is too low'],
    [
      'paying yourself',
      async () => {
        owners.set('99999999', addr(0xa11ce));
        return ['99999999', 1n];
      },
      'cannot pay yourself',
    ],
    [
      'frozen payer',
      async ({ payer }) => {
        await t.db.update(accounts).set({ frozen: true }).where(eq(accounts.id, payer));
        return ['12345678', 1n];
      },
      'frozen',
    ],
    [
      'frozen recipient',
      async () => {
        await t.db
          .update(accounts)
          .set({ frozen: true })
          .where(eq(accounts.address, addr(0xb0b)));
        return ['12345678', 1n];
      },
      'cannot receive',
    ],
    [
      'screened recipient',
      async () => {
        screeningDeps.exploit = new Set([addr(0xb0b)]);
        return ['12345678', 1n];
      },
      'cannot receive',
    ],
  ];
  for (const [name, setup, msg] of cases)
    test(`pay.test.ts: refusals ${name}`, async () => {
      const payer = await makeAccount(t.db, 0xa11ce);
      await makeAccount(t.db, 0xb0b);
      owners.set('12345678', addr(0xb0b));
      const [n, amt] = await setup({ payer: payer.id });
      await expect(buildPay(payer.id, n, amt)).rejects.toThrow(msg);
      expect(prepared.length).toBe(0);
      if (name === 'screened recipient') {
        const [r] = await t.db
          .select()
          .from(accounts)
          .where(eq(accounts.address, addr(0xb0b)));
        expect(r?.frozen).toBe(true); // a screening hit freezes the recipient account (16)
      }
    });

  test('pay.test.ts: sponsored then unsponsored fallback', async () => {
    // the real prepareUserOp (todo 09) with a stub bundler: sponsored first, then the paymaster declines
    numberDeps.prepare = savedNum.prepare;
    let decline = false;
    let seq = 0;
    const bundler: Bundler = {
      estimate: async () => ({
        callGasLimit: 100_000n,
        verificationGasLimit: 400_000n,
        preVerificationGas: 50_000n,
      }),
      sponsor: async () => {
        if (decline) throw new NotSponsoredError();
        return {
          paymaster: addr(0xcc),
          paymasterData:
            `0x00${(2_000_000_000 + ++seq).toString(16).padStart(12, '0')}${'0'.repeat(12)}` as Hex,
          paymasterVerificationGasLimit: 50_000n,
          paymasterPostOpGasLimit: 10_000n,
        };
      },
      send: async () => '0x',
      receipt: async () => null,
    };
    const client = {
      readContract: async () => 0n,
      getCode: async () => '0x',
      estimateFeesPerGas: async () => ({ maxFeePerGas: 1_000_000_000n, maxPriorityFeePerGas: 1_000_000n }),
    } as never;
    setAccountsDeps({ client, bundler, chainId: 99901 });
    const auth = softAuthenticator();
    const [pk] = await t.db
      .insert(passkeys)
      .values({
        credentialId: auth.credentialId,
        rpId: 'localhost',
        pubX: auth.pubX,
        pubY: auth.pubY,
        devicePubkey: uncompressedKey(auth),
        address: addr(0xa11ce),
      })
      .returning({ id: passkeys.id });
    await t.db.insert(accounts).values({ id: pk?.id as string, address: addr(0xa11ce) });
    await makeAccount(t.db, 0xb0b);
    owners.set('12345678', addr(0xb0b));
    const s = await buildPay(pk?.id as string, '12345678', 1_000_000n);
    expect(s.sponsored).toBe(true);
    expect(s.userOp.paymaster?.toLowerCase()).toBe(addr(0xcc));
    decline = true;
    const u = await buildPay(pk?.id as string, '12345678', 1_000_000n);
    expect(u.sponsored).toBe(false);
    expect(u.userOp.paymaster).toBeUndefined();
    expect(u.notice?.code).toBe('SPONSOR_PAUSED');
    expect(u.userOp.callData).toBe(s.userOp.callData);
  });
});
