import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import type { Hex } from 'viem';
import { setupTestDb, type TestDb } from '../../../test/db-setup';
import { passkeys, sponsorBudget, sponsorSpend } from '../../db/schema';
import { closeRedis, getRedis } from '../../lib/redis';
import { type Bundler, NotSponsoredError } from './bundler';
import { PREP_TTL_S, prepareUserOp, SPONSOR_QUOTA_MESSAGE, setAccountsDeps, submitUserOp } from './service';
import { softAuthenticator } from './testkit';
import { uncompressedKey } from './webauthn';

let t: TestDb;
const PM = '0x00000000000000000000000000000000000000cc' as const;
let code: Hex = '0x';
let getCodeCalls = 0;
let sponsorMode: 'ok' | 'decline' = 'ok';
const sent: { signature: Hex; factory?: string }[] = [];

const bundler: Bundler = {
  estimate: async () => ({
    callGasLimit: 100_000n,
    verificationGasLimit: 400_000n,
    preVerificationGas: 50_000n,
  }),
  sponsor: async () => {
    if (sponsorMode === 'decline') throw new NotSponsoredError();
    return {
      paymaster: PM,
      paymasterData: '0x01',
      paymasterVerificationGasLimit: 50_000n,
      paymasterPostOpGasLimit: 10_000n,
    };
  },
  send: async (op) => {
    sent.push(op);
    return '0x';
  },
  receipt: async () => null,
};
const client = {
  readContract: async () => 0n,
  getCode: async () => {
    getCodeCalls++;
    return code;
  },
  estimateFeesPerGas: async () => ({ maxFeePerGas: 1_000_000_000n, maxPriorityFeePerGas: 1_000_000n }),
} as never;

const CALL_TO = '0x00000000000000000000000000000000000000aa' as const;
const CALL = [{ to: CALL_TO, value: 1n, data: '0x' as const }];

async function newAccount(n: number) {
  const auth = softAuthenticator();
  const address = `0x${n.toString(16).padStart(40, '0')}`;
  const [row] = await t.db
    .insert(passkeys)
    .values({
      credentialId: auth.credentialId,
      rpId: 'localhost',
      pubX: auth.pubX,
      pubY: auth.pubY,
      devicePubkey: uncompressedKey(auth),
      address,
    })
    .returning({ id: passkeys.id });
  return { id: row?.id as string, auth };
}

beforeAll(async () => {
  t = await setupTestDb();
  setAccountsDeps({ client, bundler, chainId: 99901 });
});
beforeEach(async () => {
  await t.db.delete(sponsorSpend);
  await t.db.delete(sponsorBudget);
  code = '0x';
  sponsorMode = 'ok';
  sent.length = 0;
  setAccountsDeps({ client, bundler, chainId: 99901 });
});
afterAll(async () => {
  setAccountsDeps(undefined);
  await t.close();
  await closeRedis();
});

describe('service', () => {
  test('prep id bound, single use, 120s ttl', async () => {
    const a = await newAccount(0x1001);
    const b = await newAccount(0x1002);
    const p = await prepareUserOp(a.id, CALL, { purpose: 'reload' });
    const ttl = await getRedis().ttl(`userop:prep:${p.id}`);
    expect(ttl).toBeGreaterThan(110);
    expect(ttl).toBeLessThanOrEqual(PREP_TTL_S);
    // unknown id
    await expect(submitUserOp(a.id, crypto.randomUUID(), a.auth.assert(p.challenge))).rejects.toMatchObject({
      code: 'NOT_FOUND',
    });
    // another account's prep id is refused and NOT consumed
    await expect(submitUserOp(b.id, p.id, b.auth.assert(p.challenge))).rejects.toMatchObject({
      code: 'FORBIDDEN',
    });
    // the owner signs exactly the userOp hash
    const r = await submitUserOp(a.id, p.id, a.auth.assert(p.challenge));
    expect(r.userOpHash).toBe(p.hash);
    expect(sent.length).toBe(1);
    // second submit of the same id
    await expect(submitUserOp(a.id, p.id, a.auth.assert(p.challenge))).rejects.toMatchObject({
      code: 'NOT_FOUND',
    });
    expect(sent.length).toBe(1);
    // expired
    const q = await prepareUserOp(a.id, CALL, { purpose: 'reload' });
    await getRedis().del(`userop:prep:${q.id}`);
    await expect(submitUserOp(a.id, q.id, a.auth.assert(q.challenge))).rejects.toMatchObject({
      code: 'NOT_FOUND',
    });
    // a signature over another challenge is refused and the sponsor reservation released
    const w = await prepareUserOp(a.id, [{ to: CALL_TO, value: 2n, data: '0x' as const }], {
      purpose: 'reload',
    });
    await expect(submitUserOp(a.id, w.id, a.auth.assert(q.challenge))).rejects.toMatchObject({
      code: 'FORBIDDEN',
    });
    const rows = await t.db.select().from(sponsorSpend);
    expect(rows.find((x) => x.prepId === w.id)?.status).toBe('released');
    expect(rows.find((x) => x.prepId === p.id)?.userOpHash).toBe(p.hash.toLowerCase());
    // the identical op prepared twice (same nonce, same calls) and sent twice: one reservation, never two
    const d1 = await prepareUserOp(a.id, CALL, { purpose: 'reload' });
    expect(d1.hash).toBe(p.hash);
    await submitUserOp(a.id, d1.id, a.auth.assert(d1.challenge));
    const after = await t.db.select().from(sponsorSpend);
    expect(after.find((x) => x.prepId === d1.id)?.status).toBe('released');
  });

  test('initCode only when undeployed', async () => {
    const a = await newAccount(0x2001);
    getCodeCalls = 0;
    const first = await prepareUserOp(a.id, CALL, { purpose: 'deploy' });
    expect(first.userOp.factory).toBe('0x2577507b78c2008Ff367261CB6285d44ba5eF2E9');
    expect(first.userOp.factoryData?.length).toBeGreaterThan(10);
    const again = await prepareUserOp(a.id, CALL, { purpose: 'reload' });
    expect(again.userOp.factory).toBeDefined();
    expect(getCodeCalls).toBe(2); // empty code is not cached
    code = '0x6001';
    const later = await prepareUserOp(a.id, CALL, { purpose: 'reload' });
    expect(later.userOp.factory).toBeUndefined();
    expect(later.userOp.factoryData).toBeUndefined();
    await prepareUserOp(a.id, CALL, { purpose: 'reload' });
    expect(getCodeCalls).toBe(3); // non-empty code is cached
  });

  test('unsponsored fallback op', async () => {
    const a = await newAccount(0x3001);
    const s = await prepareUserOp(a.id, CALL, { purpose: 'reload' });
    expect(s.sponsored).toBe(true);
    expect(s.userOp.paymaster).toBe(PM);
    sponsorMode = 'decline';
    const u = await prepareUserOp(a.id, CALL, { purpose: 'reload' });
    expect(u.sponsored).toBe(false);
    expect(u.userOp.paymaster).toBeUndefined();
    expect(u.userOp.paymasterData).toBeUndefined();
    expect(u.userOp.callData).toBe(s.userOp.callData); // the user's action is kept
    expect(u.notice?.code).toBe('SPONSOR_PAUSED');
    const rows = await t.db.select().from(sponsorSpend);
    expect(rows.find((x) => x.prepId === u.id)?.status).toBe('released');
    // over the per-account quota: still prepared, unsponsored, with the quota message
    sponsorMode = 'ok';
    for (let i = 0; i < 19; i++)
      expect((await prepareUserOp(a.id, CALL, { purpose: 'reload' })).sponsored).toBe(true);
    const q = await prepareUserOp(a.id, CALL, { purpose: 'reload' });
    expect(q.sponsored).toBe(false);
    expect(q.notice).toEqual({ code: 'SPONSOR_QUOTA', message: SPONSOR_QUOTA_MESSAGE });
    const r = await submitUserOp(a.id, q.id, a.auth.assert(q.challenge));
    expect(r.userOpHash).toBe(q.hash);
    expect(sent.at(-1)?.signature).toMatch(/^0x/);
  });
});
