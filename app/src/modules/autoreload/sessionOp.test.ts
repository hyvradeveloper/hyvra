import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import type { Address, Hex } from 'viem';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { setupTestDb, type TestDb } from '../../../test/db-setup';
import { sponsorSpend } from '../../db/schema';
import { closeRedis } from '../../lib/redis';
import type { UnsignedUserOp } from '../accounts/userop';
import { seedCard } from '../cards/testkit';
import { bundlerUrl, sendSessionOp, sessionOpDeps } from './sessionOp';

// ind1-M2: the policy reverts (Kernel PolicyFailed) in simulation for an op without its paymaster, so the keeper must
// get the gas from the sponsor (paymaster attached), never from a bare eth_estimateUserOperationGas first.
const PM: Address = '0x00000000000000000000000000000000000000aa';
let t: TestDb;
let calls: string[] = [];
let sent: UnsignedUserOp[] = [];
let pmAnswer: () => unknown = () => null;
const saved = { ...sessionOpDeps };

beforeAll(async () => {
  t = await setupTestDb();
  Object.assign(sessionOpDeps, {
    client: () => ({
      readContract: async () => 0n,
      estimateFeesPerGas: async () => ({ maxFeePerGas: 1_000n, maxPriorityFeePerGas: 1n }),
      getChainId: async () => 31337,
    }),
    rpc: async (method: string) => {
      calls.push(method);
      if (method === 'pm_sponsorUserOperation') return pmAnswer();
      if (method === 'eth_estimateUserOperationGas')
        throw new Error('UserOperation reverted during simulation with reason: AA23 reverted 0x3e4983f6');
      throw new Error(`unexpected ${method}`);
    },
    bundler: () => ({
      send: async (op: UnsignedUserOp) => {
        sent.push(op);
        return `0x${'cd'.repeat(32)}`;
      },
    }),
    paymaster: () => PM,
    requireSponsor: true,
  });
});
beforeEach(async () => {
  await t.reset();
  calls = [];
  sent = [];
});
afterAll(async () => {
  Object.assign(sessionOpDeps, saved);
  await t.close();
  await closeRedis();
});

const input = async () => {
  const { accountId, address } = await seedCard(t.db);
  return {
    accountId,
    sender: address,
    key: privateKeyToAccount(generatePrivateKey()),
    callData: '0x1234' as Hex,
    day: 20_000,
    now: new Date(),
  };
};

describe('sendSessionOp', () => {
  test('the sponsor estimates the gas with its paymaster attached, no bare estimate first', async () => {
    pmAnswer = () => ({
      paymaster: PM,
      paymasterData: '0x',
      paymasterVerificationGasLimit: '0x186a0',
      paymasterPostOpGasLimit: '0xc350',
      callGasLimit: '0x30d40',
      verificationGasLimit: '0x493e0',
      preVerificationGas: '0xc350',
    });
    const r = await sendSessionOp(await input());
    expect(r.status).toBe('sent');
    expect(calls).toEqual(['pm_sponsorUserOperation']);
    expect(sent).toHaveLength(1);
    expect(sent[0]?.paymaster?.toLowerCase()).toBe(PM);
    expect(sent[0]?.callGasLimit).toBe(200_000n);
    expect(await t.db.select().from(sponsorSpend)).toHaveLength(1);
  });

  test('a sponsor that reverts in simulation means the op was refused', async () => {
    pmAnswer = () => {
      throw new Error('AA23 reverted 0x3e4983f6');
    };
    const r = await sendSessionOp(await input());
    expect(r.status).toBe('refused');
    expect(sent).toHaveLength(0);
  });

  test('a declining sponsor, a wrong paymaster or no gas limits: no op (R10)', async () => {
    for (const answer of [
      null,
      {
        paymaster: '0x00000000000000000000000000000000000000bb',
        callGasLimit: '0x1',
        verificationGasLimit: '0x1',
        preVerificationGas: '0x1',
      },
      { paymaster: PM },
    ]) {
      pmAnswer = () => answer;
      expect(await sendSessionOp(await input())).toEqual({ status: 'no_budget', reason: 'sponsor' });
    }
    expect(sent).toHaveLength(0);
    expect(await t.db.select().from(sponsorSpend)).toHaveLength(0);
  });
});

describe('keeper bundler URL (BACKLOG 76)', () => {
  const base = { CHAIN_ID: 31337, ALTO_URL: 'http://127.0.0.1:4337' };
  test('pimlico mode follows PIMLICO_BASE_URL (the fork sponsor proxy), default the real host', () => {
    expect(
      bundlerUrl({ ...base, BUNDLER_MODE: 'pimlico', PIMLICO_BASE_URL: 'http://127.0.0.1:8728/' }, 'k'),
    ).toBe('http://127.0.0.1:8728/v2/31337/rpc?apikey=k');
    expect(
      bundlerUrl({ ...base, BUNDLER_MODE: 'pimlico', PIMLICO_BASE_URL: 'https://api.pimlico.io' }, 'k'),
    ).toBe('https://api.pimlico.io/v2/31337/rpc?apikey=k');
  });
  test('alto mode uses ALTO_URL', () => {
    expect(
      bundlerUrl({ ...base, BUNDLER_MODE: 'alto', PIMLICO_BASE_URL: 'https://api.pimlico.io' }, 'k'),
    ).toBe('http://127.0.0.1:4337');
  });
});
