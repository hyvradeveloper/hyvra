import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import type { Hex } from 'viem';
import { zeroAddress } from 'viem';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { setupTestDb, type TestDb } from '../../../test/db-setup';
import { accounts, indexedLogs, passkeys, reloadOrders, sponsorBudget, sponsorSpend } from '../../db/schema';
import { AppError } from '../../lib/errors';
import { closeRedis, getRedis } from '../../lib/redis';
import { buildLink, buildUnlink, linkChallenge, linkDeps } from '../hyper/link';
import { buildClaimNumber, numberDeps } from '../pay/numbers';
import { type Bundler, NotSponsoredError } from './bundler';
import { callPolicyDeps } from './callPolicy';
import { settleSponsorships, UNSENT_RELEASE_MS } from './jobs';
import {
  OPEN_SELECTOR,
  REFUND_SELECTOR,
  RELOAD_COOLDOWN_MESSAGE,
  RELOAD_OFF_MESSAGE,
  RELOAD_OPEN_MESSAGE,
  reloadGateDeps,
} from './reloadGate';
import { PREP_TTL_S, prepareUserOp, SPONSOR_QUOTA_MESSAGE, setAccountsDeps, submitUserOp } from './service';
import { seedRefund, softAuthenticator } from './testkit';
import { uncompressedKey } from './webauthn';

let t: TestDb;
const PM = '0x00000000000000000000000000000000000000cc' as const;
let code: Hex = '0x';
let getCodeCalls = 0;
let sponsorMode: 'ok' | 'decline' | 'unique' = 'ok';
let pmSeq = 0;
const minedElsewhere = new Set<string>(); // hashes the client sent through another bundler (ind1-M1)
const sent: { signature: Hex; factory?: string }[] = [];

// 'zeroHype': like a real bundler for an account with 0 HYPE, the plain estimate (no paymaster) fails AA21 and the
// sponsor estimates with its paymaster attached and returns the limits (BACKLOG 54). 'reverts': both refuse.
let chainMode: 'ok' | 'zeroHype' | 'reverts' = 'ok';
let estimateCalls = 0;
const bundler: Bundler = {
  estimate: async (op) => {
    estimateCalls++;
    if (chainMode !== 'ok' && !op.paymaster)
      throw new AppError('CHAIN_STATE', 'This action would fail on chain, so it was not sent.', 409);
    return {
      callGasLimit: 100_000n,
      verificationGasLimit: 400_000n,
      preVerificationGas: 50_000n,
    };
  },
  sponsor: async () => {
    if (sponsorMode === 'decline' || chainMode === 'reverts') throw new NotSponsoredError();
    if (chainMode === 'zeroHype')
      return {
        paymaster: PM,
        paymasterData: '0x02',
        paymasterVerificationGasLimit: 50_000n,
        paymasterPostOpGasLimit: 10_000n,
        callGasLimit: 110_000n,
        verificationGasLimit: 420_000n,
        preVerificationGas: 55_000n,
      };
    return {
      paymaster: PM,
      // 'unique': a fresh paymaster signature per call (like Pimlico), so identical calls get distinct hashes
      paymasterData:
        sponsorMode === 'unique'
          ? (`0x00${(2_000_000_000 + ++pmSeq).toString(16).padStart(12, '0')}${'0'.repeat(12)}` as Hex)
          : '0x01',
      paymasterVerificationGasLimit: 50_000n,
      paymasterPostOpGasLimit: 10_000n,
    };
  },
  send: async (op) => {
    sent.push(op);
    return '0x';
  },
  receipt: async (h) =>
    minedElsewhere.has(h.toLowerCase()) ? { success: true, txHash: h, actualGasCost: 10n ** 15n } : null,
};
const client = {
  readContract: async () => 0n,
  getCode: async () => {
    getCodeCalls++;
    return code;
  },
  estimateFeesPerGas: async () => ({ maxFeePerGas: 1_000_000_000n, maxPriorityFeePerGas: 1_000_000n }),
} as never;

// SR-M1: sponsored ops must match their purpose's call shapes; CALL is a USDC approve to the escrow (reload shape)
const CALL_TO = '0x00000000000000000000000000000000000000aa' as const; // test USDC
const TEST_ESCROW = '0x00000000000000000000000000000000000000ee' as const;
const approveData = (spender: Hex): Hex =>
  `0x095ea7b3${spender.slice(2).padStart(64, '0')}${'00'.repeat(31)}01`;
const CALL = [{ to: CALL_TO, value: 0n, data: approveData(TEST_ESCROW) }];
const savedPolicy = callPolicyDeps.addresses;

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
  callPolicyDeps.addresses = () => ({ usdc: CALL_TO, escrow: TEST_ESCROW });
});
beforeEach(async () => {
  await t.db.delete(sponsorSpend);
  await t.db.delete(sponsorBudget);
  code = '0x';
  sponsorMode = 'ok';
  chainMode = 'ok';
  sent.length = 0;
  setAccountsDeps({ client, bundler, chainId: 99901 });
});
afterAll(async () => {
  callPolicyDeps.addresses = savedPolicy;
  setAccountsDeps(undefined);
  await t.close();
  await closeRedis();
});

describe('service', () => {
  test('prep id bound, single use, 120s ttl', async () => {
    const a = await newAccount(0x1001);
    const b = await newAccount(0x1002);
    const p = await prepareUserOp(a.id, CALL, { purpose: 'reload' });
    // ind1-M1: the reservation is bound to the hash at prepare, before the signed op reaches the client
    const bound = await t.db.select().from(sponsorSpend);
    expect(bound.find((x) => x.prepId === p.id)?.userOpHash).toBe(p.hash.toLowerCase());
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
    // a signature over another challenge is refused; the reservation is NOT released (ind1-M1: the client holds the
    // paymaster-signed op and may send it elsewhere), it stays bound to the hash for the settle job
    const w = await prepareUserOp(
      a.id,
      [{ to: CALL_TO, value: 0n, data: approveData(TEST_ESCROW).replace(/01$/, '02') as Hex }],
      {
        purpose: 'reload',
      },
    );
    await expect(submitUserOp(a.id, w.id, a.auth.assert(q.challenge))).rejects.toMatchObject({
      code: 'FORBIDDEN',
    });
    const rows = await t.db.select().from(sponsorSpend);
    expect(rows.find((x) => x.prepId === w.id)?.status).toBe('reserved');
    expect(rows.find((x) => x.prepId === w.id)?.userOpHash).toBe(w.hash.toLowerCase());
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
    const first = await prepareUserOp(a.id, CALL, { purpose: 'reload' });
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

  test('BACKLOG 54: a 0-HYPE counterfactual account gets its first op sponsored', async () => {
    const a = await newAccount(0x2501);
    chainMode = 'zeroHype';
    estimateCalls = 0;
    const p = await prepareUserOp(a.id, CALL, { purpose: 'reload' });
    expect(estimateCalls).toBe(1); // the plain estimate was tried and refused (AA21)
    expect(p.sponsored).toBe(true);
    expect(p.notice).toBeUndefined();
    expect(p.userOp.factory).toBeDefined(); // first op deploys the account
    expect(p.userOp.paymaster).toBe(PM);
    // the limits come from the sponsor's estimate with the paymaster attached
    expect(p.userOp.callGasLimit).toBe(110_000n);
    expect(p.userOp.verificationGasLimit).toBe(420_000n);
    expect(p.userOp.preVerificationGas).toBe(55_000n);
    const bound = (await t.db.select().from(sponsorSpend)).find((x) => x.prepId === p.id);
    expect(bound?.status).toBe('reserved');
    expect(bound?.userOpHash).toBe(p.hash.toLowerCase());
    const r = await submitUserOp(a.id, p.id, a.auth.assert(p.challenge));
    expect(r.userOpHash).toBe(p.hash);
    expect(sent.at(-1)?.factory).toBeDefined();
    // an op that really reverts is still refused with the would-fail error and nothing is reserved
    chainMode = 'reverts';
    const before = (await t.db.select().from(sponsorSpend)).length;
    await expect(prepareUserOp(a.id, CALL, { purpose: 'reload' })).rejects.toMatchObject({
      code: 'CHAIN_STATE',
      status: 409,
    });
    expect((await t.db.select().from(sponsorSpend)).length).toBe(before);
  });

  test('BACKLOG 71.3: a fresh 0-HYPE account gets its number claim and HyperCore link sponsored', async () => {
    // todo 21 finding 3: both came back "would fail on chain" (AA21) for a new account. Through the real
    // prepareUserOp and the real SR-M1 call policy (purposes number and link), the paymaster estimate sponsors them.
    const NUMBERS = '0x00000000000000000000000000000000000000d1' as const;
    const REG = '0x00000000000000000000000000000000000000d2' as const;
    const savedNum = { ...numberDeps };
    const savedLink = { ...linkDeps };
    callPolicyDeps.addresses = () => ({
      usdc: CALL_TO,
      escrow: TEST_ESCROW,
      numbers: NUMBERS,
      registry: REG,
    });
    Object.assign(numberDeps, {
      registry: () => NUMBERS,
      numberOf: async () => 0,
      accountOf: async () => zeroAddress,
    });
    const hyperKey = privateKeyToAccount(generatePrivateKey());
    chainMode = 'zeroHype';
    code = '0x'; // counterfactual: the first op carries initCode
    try {
      const a = await newAccount(0x7131);
      const acct = `0x${(0x7131).toString(16).padStart(40, '0')}` as Hex;
      // the indexed account row the number claim reads (the passkey row carries the same id)
      await t.db.insert(accounts).values({ id: a.id, address: acct });
      Object.assign(linkDeps, {
        registry: () => REG,
        chainId: () => 99901,
        accountAddress: async () => acct,
        domain: async () => ({
          name: 'HyvraHyperAddressRegistry',
          version: '1',
          chainId: 99901,
          verifyingContract: REG,
        }),
        nonce: async () => 0n,
        screen: async () => ({ ok: true }),
      });
      const n = await buildClaimNumber(a.id);
      expect(n.sponsored).toBe(true);
      expect(n.notice).toBeUndefined();
      expect(n.userOp.paymaster).toBe(PM);
      expect(n.userOp.factory).toBeDefined();

      const { typedData } = await linkChallenge(a.id, hyperKey.address);
      const sig = await hyperKey.signTypedData(typedData);
      const l = await buildLink(a.id, hyperKey.address, sig);
      expect(l.sponsored).toBe(true);
      expect(l.notice).toBeUndefined();
      expect(l.userOp.paymaster).toBe(PM);
      expect(l.challenge).toBeTruthy();
      const u = await buildUnlink(a.id);
      expect(u.sponsored).toBe(true);
      // both reserved on the sponsor budget under their own purpose
      const spent = await t.db.select().from(sponsorSpend);
      expect(spent.map((x) => x.purpose).sort()).toEqual(['link', 'link', 'number']);
      // the call policy is what decides: a link call to some other contract is built unsponsored with the notice
      linkDeps.registry = () => '0x00000000000000000000000000000000000000d3';
      const stray = await buildUnlink(a.id);
      expect(stray.sponsored).toBe(false);
      expect(stray.notice?.code).toBe('SPONSOR_NOT_COVERED');
    } finally {
      Object.assign(numberDeps, savedNum);
      Object.assign(linkDeps, savedLink);
      callPolicyDeps.addresses = () => ({ usdc: CALL_TO, escrow: TEST_ESCROW });
    }
  });

  test('BACKLOG 61: a fresh 0-HYPE account reload (approve + open, initCode) is sponsored; a refund then gates it', async () => {
    // 20c finding 4 on the fork: the account was the lifecycle row's, whose order had just been refunded, so the build
    // hit the BACKLOG 56 cooldown (unsponsored by design) while sponsorAllowed (no gate) said ok. A really fresh
    // account with no order must be sponsored on the 0-HYPE path.
    const savedEscrow = reloadGateDeps.escrow;
    const ESCROW = '0x00000000000000000000000000000000000000ee' as const;
    reloadGateDeps.escrow = () => ESCROW;
    // auto-reload on: this covers the escrow open the keeper still uses (off at launch, issue fee step 10)
    const savedOn = reloadGateDeps.autoreloadEnabled;
    reloadGateDeps.autoreloadEnabled = () => true;
    chainMode = 'zeroHype';
    code = '0x'; // counterfactual: the op carries initCode
    try {
      const a = await newAccount(0x6101);
      const addr = `0x${(0x6101).toString(16).padStart(40, '0')}` as Hex;
      await t.db.insert(accounts).values({ id: a.id, address: addr });
      const RELOAD = [
        {
          to: CALL_TO as Hex,
          value: 0n,
          data: approveData(ESCROW),
        },
        { to: ESCROW, value: 0n, data: `${OPEN_SELECTOR}${'00'.repeat(96)}` as Hex },
      ];
      const r = await prepareUserOp(a.id, RELOAD, { purpose: 'reload' });
      expect(r.userOp.factory).toBeDefined();
      expect(r.notice).toBeUndefined();
      expect(r.sponsored).toBe(true);
      expect(r.userOp.paymaster).toBe(PM);
      expect(r.userOp.verificationGasLimit).toBe(420_000n);
      // the fork's sequence: that order is opened, then refunded; the next build is gated and says why
      await t.db.insert(reloadOrders).values({
        id: 61n,
        accountId: a.id,
        amount: '10000000',
        fee: '50000',
        status: 'open',
        deadline: new Date(Date.now() + 600_000),
      });
      await seedRefund(t.db, 61n, new Date());
      const g = await prepareUserOp(a.id, RELOAD, { purpose: 'reload' });
      expect(g.sponsored).toBe(false);
      expect(g.notice?.code).toBe('SPONSOR_RELOAD_COOLDOWN');
      // a plain op from the same account stays sponsored (what the fork row saw)
      expect((await prepareUserOp(a.id, CALL, { purpose: 'reload' })).sponsored).toBe(true);
    } finally {
      chainMode = 'ok';
      reloadGateDeps.escrow = savedEscrow;
      reloadGateDeps.autoreloadEnabled = savedOn;
      await t.db.delete(indexedLogs);
      await t.db.delete(reloadOrders);
    }
  });

  test('a reload open is not sponsored while auto-reload is off', async () => {
    const saved = { ...reloadGateDeps };
    const ESCROW = '0x00000000000000000000000000000000000000ee' as const;
    reloadGateDeps.escrow = () => ESCROW;
    reloadGateDeps.autoreloadEnabled = () => false;
    try {
      const a = await newAccount(0x5611);
      const addr = `0x${(0x5611).toString(16).padStart(40, '0')}` as Hex;
      await t.db.insert(accounts).values({ id: a.id, address: addr });
      const OPEN = [{ to: ESCROW, value: 0n, data: `${OPEN_SELECTOR}${'00'.repeat(96)}` as Hex }];
      // still built, unsponsored, with its own notice
      const o = await prepareUserOp(a.id, OPEN, { purpose: 'reload' });
      expect(o.sponsored).toBe(false);
      expect(o.userOp.paymaster).toBeUndefined();
      expect(o.notice).toEqual({ code: 'SPONSOR_RELOAD_OFF', message: RELOAD_OFF_MESSAGE });
      // a refund of an old escrow order stays sponsored
      const REFUND = [{ to: ESCROW, value: 0n, data: `${REFUND_SELECTOR}${'00'.repeat(32)}` as Hex }];
      expect((await prepareUserOp(a.id, REFUND, { purpose: 'refund' })).sponsored).toBe(true);
      // with auto-reload on, the open is sponsored again
      reloadGateDeps.autoreloadEnabled = () => true;
      expect((await prepareUserOp(a.id, OPEN, { purpose: 'reload' })).sponsored).toBe(true);
    } finally {
      Object.assign(reloadGateDeps, saved);
    }
  });

  test('BACKLOG 56: no sponsored reload open with an open order or within the refund cooldown', async () => {
    const savedEscrow = reloadGateDeps.escrow;
    const ESCROW = '0x00000000000000000000000000000000000000ee' as const;
    reloadGateDeps.escrow = () => ESCROW;
    const savedOn = reloadGateDeps.autoreloadEnabled;
    reloadGateDeps.autoreloadEnabled = () => true;
    try {
      const a = await newAccount(0x5601);
      const addr = `0x${(0x5601).toString(16).padStart(40, '0')}` as Hex;
      await t.db.insert(accounts).values({ id: a.id, address: addr });
      const OPEN = [{ to: ESCROW, value: 0n, data: `${OPEN_SELECTOR}${'00'.repeat(96)}` as Hex }];
      const order = (id: bigint, status: string) =>
        t.db.insert(reloadOrders).values({
          id,
          accountId: a.id,
          amount: '10000000',
          fee: '50000',
          status,
          deadline: new Date(Date.now() + 600_000),
        });
      // no order yet: sponsored
      expect((await prepareUserOp(a.id, OPEN, { purpose: 'reload' })).sponsored).toBe(true);
      // an open order: refused with its own code, nothing reserved for this prepare
      await order(1n, 'open');
      const o = await prepareUserOp(a.id, OPEN, { purpose: 'reload' });
      expect(o.sponsored).toBe(false);
      expect(o.userOp.paymaster).toBeUndefined();
      expect(o.notice).toEqual({ code: 'SPONSOR_RELOAD_OPEN', message: RELOAD_OPEN_MESSAGE });
      expect((await t.db.select().from(sponsorSpend)).find((x) => x.prepId === o.id)).toBeUndefined();
      // other calls from the same account are still sponsored
      expect((await prepareUserOp(a.id, CALL, { purpose: 'reload' })).sponsored).toBe(true);
      // refunded 10 minutes ago: cooldown
      await seedRefund(t.db, 1n, new Date(Date.now() - 10 * 60_000));
      const c = await prepareUserOp(a.id, OPEN, { purpose: 'reload' });
      expect(c.notice).toEqual({ code: 'SPONSOR_RELOAD_COOLDOWN', message: RELOAD_COOLDOWN_MESSAGE });
      expect(c.sponsored).toBe(false);
      // the 0-HYPE path (BACKLOG 54) honours the gate too: the sponsor's limits, no paymaster
      chainMode = 'zeroHype';
      const z = await prepareUserOp(a.id, OPEN, { purpose: 'reload' });
      expect(z.notice?.code).toBe('SPONSOR_RELOAD_COOLDOWN');
      expect(z.sponsored).toBe(false);
      expect(z.userOp.paymaster).toBeUndefined();
      expect(z.userOp.callGasLimit).toBe(110_000n);
      chainMode = 'ok';
      // a filled order does not block, and the cooldown ends after 60 minutes
      await order(2n, 'filled');
      await seedRefund(t.db, 1n, new Date(Date.now() - 61 * 60_000));
      const ok = await prepareUserOp(a.id, OPEN, { purpose: 'reload' });
      expect(ok.sponsored).toBe(true);
      expect(ok.notice).toBeUndefined();
    } finally {
      reloadGateDeps.escrow = savedEscrow;
      reloadGateDeps.autoreloadEnabled = savedOn;
      await t.db.delete(indexedLogs);
      await t.db.delete(reloadOrders);
    }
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
    sponsorMode = 'unique';
    for (let i = 0; i < 19; i++)
      expect((await prepareUserOp(a.id, CALL, { purpose: 'reload' })).sponsored).toBe(true);
    const q = await prepareUserOp(a.id, CALL, { purpose: 'reload' });
    expect(q.sponsored).toBe(false);
    expect(q.notice).toEqual({ code: 'SPONSOR_QUOTA', message: SPONSOR_QUOTA_MESSAGE });
    const r = await submitUserOp(a.id, q.id, a.auth.assert(q.challenge));
    expect(r.userOpHash).toBe(q.hash);
    expect(sent.at(-1)?.signature).toMatch(/^0x/);
    // each sponsored prepare is bound to its own hash with the signature's validUntil
    const bound = (await t.db.select().from(sponsorSpend)).filter(
      (x) => x.accountId === a.id && x.status === 'reserved',
    );
    expect(bound.length).toBeGreaterThanOrEqual(19);
    expect(bound.every((x) => x.userOpHash !== null)).toBe(true);
    expect(bound.filter((x) => x.validUntil !== null).length).toBe(19);
    sponsorMode = 'ok';
  });

  /**
   * ind1-M1 regression (port of .audit-grade/poc/sponsor-self-submit.test.ts): the client fills its per-account quota
   * with sponsored prepares, signs each returned op and sends it through another bundler, never calling submit.
   * Before the fix the settle job released every one as unsent (spent 0) and the quota never bound.
   */
  test('ind1-M1: self-submitted sponsored ops settle from the receipt and the quota binds', async () => {
    const a = await newAccount(0x4001);
    sponsorMode = 'unique';
    const preps: Awaited<ReturnType<typeof prepareUserOp>>[] = [];
    for (let i = 0; i < 20; i++) {
      const p = await prepareUserOp(a.id, CALL, { purpose: 'reload' });
      expect(p.sponsored).toBe(true);
      preps.push(p);
    }
    expect((await prepareUserOp(a.id, CALL, { purpose: 'reload' })).sponsored).toBe(false);
    for (const p of preps) minedElsewhere.add(p.hash.toLowerCase());
    const later = new Date(Date.now() + UNSENT_RELEASE_MS + 1000);
    const r = await settleSponsorships(later);
    expect(r.released).toBe(0);
    expect(r.settled).toBeGreaterThanOrEqual(20);
    const rows = (await t.db.select().from(sponsorSpend)).filter((x) => x.accountId === a.id);
    const mine = rows.filter((x) => preps.some((p) => p.id === x.prepId));
    expect(mine.every((x) => x.status === 'settled' && x.actualMicros !== null && x.actualMicros > 0n)).toBe(
      true,
    );
    // the same day, the account is still over its quota
    const again = await prepareUserOp(a.id, CALL, { purpose: 'reload' });
    expect(again.sponsored).toBe(false);
    expect(again.notice?.code).toBe('SPONSOR_QUOTA');
    sponsorMode = 'ok';
  });
});

describe('SR-M1: account.prepare sponsors only allowlisted call shapes', () => {
  test('arbitrary calls are built unsponsored; the honest reload is still sponsored', async () => {
    const atk = await newAccount(0x7101);
    const honest = await newAccount(0x7102);
    for (const purpose of ['pay', 'reload', 'deploy', 'withdraw'] as const) {
      const r = await prepareUserOp(
        atk.id,
        [{ to: '0x000000000000000000000000000000000000dead', value: 0n, data: '0x12345678' }],
        {
          purpose,
        },
      );
      expect(r.sponsored).toBe(false);
      expect(r.notice?.code).toBe('SPONSOR_NOT_COVERED');
    }
    expect(await t.db.select().from(sponsorSpend)).toHaveLength(0); // nothing reserved for the attacker
    const ok = await prepareUserOp(honest.id, CALL, { purpose: 'reload' });
    expect(ok.sponsored).toBe(true);
  });

  test('an allowlisted call whose gas is over SPONSOR_MAX_OP_GAS is not sponsored', async () => {
    const a = await newAccount(0x7201);
    const big: Bundler = {
      ...bundler,
      estimate: async () => ({
        callGasLimit: 50_000_000n,
        verificationGasLimit: 400_000n,
        preVerificationGas: 50_000n,
      }),
    };
    setAccountsDeps({ client, bundler: big, chainId: 99901 });
    const r = await prepareUserOp(a.id, CALL, { purpose: 'reload' });
    expect(r.sponsored).toBe(false);
    expect(r.notice?.code).toBe('SPONSOR_NOT_COVERED');
    expect(await t.db.select().from(sponsorSpend)).toHaveLength(0);
  });
});
