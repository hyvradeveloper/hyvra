import { eq } from 'drizzle-orm';
import { type Address, encodeFunctionData, erc20Abi, getAddress, type Hex } from 'viem';
import { db } from '../../db/client';
import { accounts } from '../../db/schema';
import { AppError } from '../../lib/errors';
import { publicClient } from '../../lib/viem';
import { prepareUserOp } from '../accounts/service';
import type { Call, UnsignedUserOp } from '../accounts/userop';
import { type GuardResult, priceGuard, SLIPPAGE_BPS } from '../runner/guard';
import { assertBuildSafe, type BuiltTx, KYBER_ROUTER, kyberBuild, kyberRoute } from '../runner/kyber';
import { KHYPE, KYBER_NATIVE, USDC } from '../runner/pools';

/**
 * Todo 17 R13: swap HYPE or kHYPE held by the account into USDC on Elysium, guarded like todo 14: the price guard must
 * pass (else the route is paused), minOut comes from the TWAP (never from the quote), the built calldata is checked
 * with `assertBuildSafe` (router, swap(), recipient = the account, tokenIn, amountIn, no fee, minReturn >= ours).
 */
export type SwapInAsset = 'HYPE' | 'kHYPE';

export const swapInDeps = {
  guard: (asset: SwapInAsset): Promise<GuardResult> => priceGuard(asset, 180),
  route: kyberRoute,
  build: kyberBuild,
  async balanceOf(asset: SwapInAsset, holder: Address): Promise<bigint> {
    if (asset === 'HYPE') return publicClient.getBalance({ address: holder });
    return publicClient.readContract({
      address: KHYPE,
      abi: erc20Abi,
      functionName: 'balanceOf',
      args: [holder],
    });
  },
  prepare: prepareUserOp,
};

/** USDC micros for `amountIn` (1e18 units) at the TWAP (USD micros per whole asset), less slippage, rounded down. */
export function usdcMinOut(amountIn: bigint, twapUsdPerUnitE18: bigint, slippageBps = SLIPPAGE_BPS): bigint {
  if (amountIn <= 0n || twapUsdPerUnitE18 <= 0n) throw new AppError('VALIDATION', 'Nothing to swap.');
  return (amountIn * twapUsdPerUnitE18 * BigInt(10_000 - slippageBps)) / (10n ** 18n * 10_000n);
}

/**
 * The guarded Kyber swap for `account` (sender and recipient). For native HYPE the router call carries exactly
 * `amountIn` as value; assertBuildSafe (written for ERC-20 inputs) then runs on the same call with that value checked
 * here and set aside.
 */
export async function swapInCalls(
  account: Address,
  asset: SwapInAsset,
  amountIn: bigint,
): Promise<{ calls: Call[]; minOut: bigint; quoteOut: bigint; built: BuiltTx }> {
  const g = await swapInDeps.guard(asset);
  if (!g.ok) throw new AppError('UPSTREAM_UNAVAILABLE', `Swap is paused: price guard (${g.reason}).`);
  const minOut = usdcMinOut(amountIn, g.twapUsdPerUnitE18);
  const tokenIn = asset === 'HYPE' ? KYBER_NATIVE : KHYPE;
  const summary = await swapInDeps.route(tokenIn, USDC, amountIn);
  const built = await swapInDeps.build(summary, account, account, minOut);
  const expect = { router: KYBER_ROUTER, recipient: account, tokenIn, amountIn, minOut, tokenOut: USDC };
  if (asset === 'HYPE') {
    if (built.value !== amountIn) throw new AppError('CHAIN_STATE', 'unsafe kyber build: value');
    assertBuildSafe({ ...built, value: 0n }, expect);
  } else {
    assertBuildSafe(built, expect);
  }
  const swap: Call = { to: built.to, value: built.value, data: built.data };
  const calls: Call[] =
    asset === 'HYPE'
      ? [swap]
      : [
          {
            to: KHYPE,
            value: 0n,
            data: encodeFunctionData({
              abi: erc20Abi,
              functionName: 'approve',
              args: [KYBER_ROUTER, amountIn],
            }),
          },
          swap,
          {
            to: KHYPE,
            value: 0n,
            data: encodeFunctionData({ abi: erc20Abi, functionName: 'approve', args: [KYBER_ROUTER, 0n] }),
          },
        ];
  return { calls, minOut, quoteOut: BigInt(summary.amountOut), built };
}

/** fund.swapBuild: refused for a frozen account or a balance below `amountIn`; sponsored under purpose `fund`. */
export async function buildSwapIn(
  accountId: string,
  asset: SwapInAsset,
  amountIn: bigint,
): Promise<{
  prepId: string;
  userOp: UnsignedUserOp;
  hash: Hex;
  challenge: string;
  sponsored: boolean;
  notice?: { code: string; message: string };
  minOut: string;
  quoteOut: string;
}> {
  if (amountIn <= 0n) throw new AppError('VALIDATION', 'Enter an amount above zero.');
  const [acct] = await db
    .select({ address: accounts.address, frozen: accounts.frozen })
    .from(accounts)
    .where(eq(accounts.id, accountId));
  if (!acct) throw new AppError('NOT_FOUND', 'Account not found.');
  if (acct.frozen) throw new AppError('FORBIDDEN', 'Your account is frozen. Swaps are paused.');
  const account = getAddress(acct.address);
  if ((await swapInDeps.balanceOf(asset, account)) < amountIn)
    throw new AppError('INSUFFICIENT_BALANCE', `Your ${asset} balance is too low.`);
  const { calls, minOut, quoteOut } = await swapInCalls(account, asset, amountIn);
  const r = await swapInDeps.prepare(accountId, calls, { purpose: 'fund' });
  return {
    prepId: r.id,
    userOp: r.userOp,
    hash: r.hash,
    challenge: r.challenge,
    sponsored: r.sponsored,
    ...(r.notice ? { notice: r.notice } : {}),
    minOut: minOut.toString(),
    quoteOut: quoteOut.toString(),
  };
}
