import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { eq } from 'drizzle-orm';
import { decodeFunctionData, type Hex } from 'viem';
import { setupTestDb, type TestDb } from '../../../test/db-setup';
import { call, data, signIn, testApp } from '../../api/testing';
import { autoreloadRules } from '../../db/schema';
import { closeRedis } from '../../lib/redis';
import type { Call } from '../accounts/userop';
import { clearCardKeys, fakeEscrow, resetCardSettings, seedCard } from '../cards/testkit';
import { setEscrow } from '../reload/escrow';
import { installDeps, kernelPermissionAbi, PERMISSION_VID } from './install';
import { keeperDeps } from './keeper';
import { autoreloadSettings } from './router';
import './testkit';

let t: TestDb;
const app = testApp();
const saved = { install: { ...installDeps }, keeper: { ...keeperDeps }, settings: { ...autoreloadSettings } };
export const prepared: { calls: Call[]; purpose: string }[] = [];
const POLICY = '0x00000000000000000000000000000000000a7012' as const;

export function stubInstallDeps(installed = false) {
  // the suites that stub the install cover auto-reload itself: the flag is on (off by default at launch)
  autoreloadSettings.enabled = () => true;
  Object.assign(installDeps, {
    policy: () => POLICY,
    paymaster: () => '0x00000000000000000000000000000000000000aa',
    client: () => ({
      getCode: async () => (installed ? '0x01' : undefined),
      readContract: async ({ functionName }: { functionName: string }) => {
        if (functionName === 'configOf') return { dailyCap: installed ? 1n : 0n };
        if (functionName === 'currentNonce') return 3;
        if (functionName === 'validationConfig') return { nonce: 3, hook: POLICY };
        throw new Error(functionName);
      },
    }),
    prepare: async (_a: string, calls: Call[], o: { purpose: string }) => {
      prepared.push({ calls, purpose: o.purpose });
      return {
        id: crypto.randomUUID(),
        userOp: {
          sender: POLICY,
          nonce: 0n,
          callData: '0x' as Hex,
          callGasLimit: 0n,
          verificationGasLimit: 0n,
          preVerificationGas: 0n,
          maxFeePerGas: 0n,
          maxPriorityFeePerGas: 0n,
        },
        hash: `0x${'12'.repeat(32)}` as Hex,
        challenge: 'c',
        sponsored: true,
      };
    },
  });
}

beforeAll(async () => {
  t = await setupTestDb();
});
beforeEach(async () => {
  await t.reset();
  await clearCardKeys();
  resetCardSettings();
  setEscrow(fakeEscrow().e);
  prepared.length = 0;
  stubInstallDeps();
  keeperDeps.spentOnDay = async () => 0n;
  // these tests cover auto-reload itself: the flag is on (it is off by default at launch, BACKLOG 118)
  autoreloadSettings.enabled = () => true;
});
afterAll(async () => {
  Object.assign(installDeps, saved.install);
  Object.assign(keeperDeps, saved.keeper);
  Object.assign(autoreloadSettings, saved.settings);
  setEscrow(undefined);
  await t.close();
  await closeRedis();
});

const good = { floor: '20000000', target: '100000000', dailyCap: '200000000', maxPerReload: '50000000' };

describe('autoreload router', () => {
  test('auto-reload routes refuse while the flag is off', async () => {
    autoreloadSettings.enabled = () => false;
    const user = await signIn(t.db, { fresh: true });
    const { card } = await seedCard(t.db, { accountId: user.accountId as string });
    const r = await call(app, 'autoreload.set', { cardId: card.id, ...good }, { cookie: user.cookie });
    expect(r.status).toBe(409);
    expect(JSON.stringify(r.body)).toContain('Auto-reload is not available yet.');
    expect(prepared).toHaveLength(0);
    expect(await t.db.select().from(autoreloadRules)).toHaveLength(0);
    // the site reads the flag to hide the panel
    const g = await call(app, 'autoreload.get', undefined, { type: 'query', cookie: user.cookie });
    expect(g.status).toBe(200);
    expect(JSON.stringify(g.body)).toContain('"enabled":false');
  });

  test('invalid rules refused', async () => {
    const user = await signIn(t.db, { fresh: true });
    const { card } = await seedCard(t.db, { accountId: user.accountId as string });
    const bad: Record<string, string>[] = [
      { floor: '100000000', target: '100000000' }, // floor not below target
      { floor: '30000000', target: '20000000' },
      { target: '250000001' }, // target over 250 USDC
      { maxPerReload: '250000001', dailyCap: '250000001' },
      { dailyCap: '250000001' },
      { floor: '0' },
      { maxPerReload: '0' },
      { dailyCap: '40000000' }, // maxPerReload above the daily cap
      { floor: '1.5' }, // not integer micros
      { target: '-5' },
      { dailyCap: '1e8' },
      { maxPerReload: '500000' }, // below the 1 USDC minimum reload
    ];
    for (const b of bad) {
      const r = await call(
        app,
        'autoreload.set',
        { cardId: card.id, ...good, ...b },
        { cookie: user.cookie },
      );
      expect(r.status, JSON.stringify(b)).toBe(400);
    }
    expect(prepared).toHaveLength(0);
    expect(await t.db.select().from(autoreloadRules)).toHaveLength(0);
    // a stale session (no fresh passkey) cannot set a rule
    const stale = await signIn(t.db);
    expect(
      (await call(app, 'autoreload.set', { cardId: card.id, ...good }, { cookie: stale.cookie })).status,
    ).toBe(403);
    // someone else's card
    const other = await seedCard(t.db);
    expect(
      (await call(app, 'autoreload.set', { cardId: other.card.id, ...good }, { cookie: user.cookie })).status,
    ).toBe(403);
  });

  test('set installs the permission and approves the escrow', async () => {
    const user = await signIn(t.db, { fresh: true });
    const { card } = await seedCard(t.db, { accountId: user.accountId as string });
    const r = await call(app, 'autoreload.set', { cardId: card.id, ...good }, { cookie: user.cookie });
    expect(r.status).toBe(200);
    expect(Object.keys(data<object>(r)).sort()).toEqual([
      'challenge',
      'hash',
      'prepId',
      'sponsored',
      'userOp',
    ]);
    const p = prepared[0];
    expect(p?.purpose).toBe('autoreload_install');
    const fns = (p?.calls ?? []).map((c) => {
      try {
        return decodeFunctionData({ abi: kernelPermissionAbi, data: c.data }).functionName;
      } catch {
        return 'approve';
      }
    });
    expect(fns).toEqual(['installValidations', 'grantAccess', 'approve']);
    const inst = decodeFunctionData({ abi: kernelPermissionAbi, data: p?.calls[0]?.data as Hex });
    expect((inst.args[0] as Hex[])[0]).toBe(PERMISSION_VID);
    const [rule] = await t.db.select().from(autoreloadRules);
    expect(rule?.status).toBe('pending');
    expect(rule?.sessionKeyEnc?.startsWith('v1.')).toBe(true);
    // expiry = chain time + 90 days
    expect(rule?.expiresAt.getTime()).toBe((1_800_000_000 + 90 * 86_400) * 1000);
    const got = data<{ rule: Record<string, unknown> }>(
      await call(app, 'autoreload.get', undefined, { type: 'query', cookie: user.cookie }),
    );
    expect(got.rule.status).toBe('pending');
    expect(JSON.stringify(got)).not.toContain(rule?.sessionKeyEnc as string);
  });

  test('set over an installed permission uninstalls it first; clear stops at once', async () => {
    stubInstallDeps(true);
    const user = await signIn(t.db, { fresh: true });
    const { card } = await seedCard(t.db, { accountId: user.accountId as string });
    expect(
      (await call(app, 'autoreload.set', { cardId: card.id, ...good }, { cookie: user.cookie })).status,
    ).toBe(200);
    const names = (prepared[0]?.calls ?? [])
      .slice(0, 2)
      .map((c) => decodeFunctionData({ abi: kernelPermissionAbi, data: c.data }).functionName);
    expect(names).toEqual(['uninstallValidation', 'installValidations']);
    const inst = decodeFunctionData({ abi: kernelPermissionAbi, data: prepared[0]?.calls[1]?.data as Hex });
    expect((inst.args[1] as unknown as { nonce: number }[])[0]?.nonce).toBe(4); // stored nonce == current: Kernel bumps first
    expect((await call(app, 'autoreload.clear', undefined, { cookie: user.cookie })).status).toBe(200);
    const [rule] = await t.db
      .select()
      .from(autoreloadRules)
      .where(eq(autoreloadRules.accountId, user.accountId as string));
    expect(rule?.status).toBe('cleared');
    expect(prepared[1]?.calls).toHaveLength(2); // uninstall + approve(escrow, 0)
  });
});
