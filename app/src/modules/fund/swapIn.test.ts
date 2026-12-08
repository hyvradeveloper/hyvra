import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { eq } from 'drizzle-orm';
import { decodeFunctionData, encodeFunctionData, erc20Abi, type Hex } from 'viem';
import { setupTestDb, type TestDb } from '../../../test/db-setup';
import { accounts } from '../../db/schema';
import { closeRedis } from '../../lib/redis';
import { addr, makeAccount } from '../risk/testkit';
import { KYBER_ROUTER, kyberRouterAbi } from '../runner/kyber';
import { KHYPE, KYBER_NATIVE, USDC } from '../runner/pools';
import { buildSwapIn, swapInDeps, usdcMinOut } from './swapIn';

let t: TestDb;
const saved = { ...swapInDeps };
let minReturnBump = 0n;
let valueOverride: bigint | null = null;
let calls: Array<{ to: string; value: bigint; data: Hex }> = [];

const swapData = (tokenIn: string, recipient: string, amount: bigint, minReturn: bigint) =>
  encodeFunctionData({
    abi: kyberRouterAbi,
    functionName: 'swap',
    args: [
      {
        callTarget: addr(0x1),
        approveTarget: addr(0x1),
        targetData: '0x',
        desc: {
          srcToken: tokenIn as `0x${string}`,
          dstToken: USDC,
          srcReceivers: [],
          srcAmounts: [],
          feeReceivers: [],
          feeAmounts: [],
          dstReceiver: recipient as `0x${string}`,
          amount,
          minReturnAmount: minReturn,
          flags: 0n,
          permit: '0x',
        },
        clientData: '0x',
      },
    ],
  });

beforeAll(async () => {
  t = await setupTestDb();
});
beforeEach(async () => {
  await t.reset();
  minReturnBump = 0n;
  valueOverride = null;
  calls = [];
  Object.assign(swapInDeps, {
    guard: async () => ({ ok: true, twapUsdPerUnitE18: 58_500_000n, poolsAgreeBps: 1 }),
    balanceOf: async () => 10n ** 21n,
    route: async (tokenIn: string, _o: string, amountIn: bigint) => ({
      tokenIn,
      tokenOut: USDC,
      amountIn: amountIn.toString(),
      amountOut: '99999999999',
    }),
    build: async (
      s: { tokenIn: string; amountIn: string },
      _sender: string,
      recipient: string,
      minOut: bigint,
    ) => ({
      to: KYBER_ROUTER,
      data: swapData(s.tokenIn, recipient, BigInt(s.amountIn), minOut + minReturnBump),
      value: valueOverride ?? (s.tokenIn === KYBER_NATIVE ? BigInt(s.amountIn) : 0n),
    }),
    prepare: async (_id: string, c: typeof calls) => {
      calls = c;
      return {
        id: 'p',
        userOp: {} as never,
        hash: `0x${'11'.repeat(32)}` as Hex,
        challenge: 'c',
        sponsored: true,
      };
    },
  });
});
afterEach(() => Object.assign(swapInDeps, saved));
afterAll(async () => {
  await t.close();
  await closeRedis();
});

describe('swap in', () => {
  test('minOut from the TWAP; HYPE sends value, kHYPE approves then resets', async () => {
    const a = await makeAccount(t.db, 1);
    const one = 10n ** 18n;
    expect(usdcMinOut(one, 58_500_000n)).toBe(58_207_500n); // 58.5 USDC less 50 bps
    const h = await buildSwapIn(a.id, 'HYPE', one);
    expect(h.minOut).toBe('58207500');
    expect(calls).toHaveLength(1);
    expect(calls[0]?.value).toBe(one);
    await buildSwapIn(a.id, 'kHYPE', one);
    expect(calls.map((c) => c.to.toLowerCase())).toEqual([
      KHYPE.toLowerCase(),
      KYBER_ROUTER.toLowerCase(),
      KHYPE.toLowerCase(),
    ]);
    const ap = decodeFunctionData({ abi: erc20Abi, data: calls[2]?.data as Hex });
    expect(ap.args[1]).toBe(0n);
  });

  test('refusals: guard fail, unsafe build, wrong value, frozen, balance', async () => {
    const a = await makeAccount(t.db, 1);
    swapInDeps.guard = async () => ({ ok: false, reason: 'stale' });
    await expect(buildSwapIn(a.id, 'HYPE', 1n)).rejects.toThrow('price guard');
    swapInDeps.guard = async () => ({ ok: true, twapUsdPerUnitE18: 58_500_000n, poolsAgreeBps: 1 });
    minReturnBump = -1n;
    await expect(buildSwapIn(a.id, 'kHYPE', 10n ** 18n)).rejects.toThrow('minOut');
    minReturnBump = 0n;
    valueOverride = 1n;
    await expect(buildSwapIn(a.id, 'HYPE', 10n ** 18n)).rejects.toThrow('value');
    valueOverride = 1n;
    await expect(buildSwapIn(a.id, 'kHYPE', 10n ** 18n)).rejects.toThrow('value');
    valueOverride = null;
    swapInDeps.balanceOf = async () => 0n;
    await expect(buildSwapIn(a.id, 'HYPE', 10n ** 18n)).rejects.toThrow('balance is too low');
    await t.db.update(accounts).set({ frozen: true }).where(eq(accounts.id, a.id));
    await expect(buildSwapIn(a.id, 'HYPE', 10n ** 18n)).rejects.toThrow('frozen');
  });
});
