import { eq } from 'drizzle-orm';
import { encodeFunctionData, erc20Abi, getAddress, type Hex } from 'viem';
import { config } from '../../config';
import { db } from '../../db/client';
import { accounts } from '../../db/schema';
import { AppError } from '../../lib/errors';
import { publicClient } from '../../lib/viem';
import { reloadEscrowAbi } from '../../shared/abi';
import { prepareUserOp } from '../accounts/service';
import { OPEN, requireEscrow } from '../reload/escrow';

// account.get and reload.refund (BACKLOG 38): the two procedures the site needs that no todo's spec covered by name.

export const accountViewDeps = {
  usdcBalance: (holder: `0x${string}`): Promise<bigint> =>
    publicClient.readContract({
      address: getAddress(config.USDC_ADDRESS),
      abi: erc20Abi,
      functionName: 'balanceOf',
      args: [holder],
    }),
  hypeBalance: (holder: `0x${string}`): Promise<bigint> => publicClient.getBalance({ address: holder }),
  prepare: prepareUserOp,
};

export type AssetBalance = { asset: 'USDC' | 'HYPE'; chainId: number; raw: string; decimals: number };

/** The signed-in account only: address, balances (raw strings, native HYPE is 18 decimals), tier, number, frozen. */
export async function getAccountView(accountId: string) {
  const [a] = await db.select().from(accounts).where(eq(accounts.id, accountId));
  if (!a) throw new AppError('NOT_FOUND', 'Account not found.');
  const address = getAddress(a.address);
  let usdc: bigint;
  let hype: bigint;
  try {
    [usdc, hype] = await Promise.all([
      accountViewDeps.usdcBalance(address),
      accountViewDeps.hypeBalance(address),
    ]);
  } catch {
    throw new AppError('UPSTREAM_UNAVAILABLE', 'The network is not responding. Please try again shortly.');
  }
  const chainId = config.CHAIN_ID;
  return {
    address,
    number: a.number,
    tier: a.tier,
    frozen: a.frozen,
    balances: {
      USDC: { asset: 'USDC', chainId, raw: usdc.toString(), decimals: 6 } satisfies AssetBalance,
      HYPE: { asset: 'HYPE', chainId, raw: hype.toString(), decimals: 18 } satisfies AssetBalance,
    },
  };
}

/**
 * ReloadEscrow.refund(id) for the caller's own order, only once its deadline has passed on the chain's clock (the
 * contract's rule: refund by anyone at or after the deadline, money to the order's account). Reads the escrow, not the
 * index. Another account's order answers NOT_FOUND, like reload.status.
 */
export async function buildRefund(accountId: string, orderId: bigint) {
  const [a] = await db.select({ address: accounts.address }).from(accounts).where(eq(accounts.id, accountId));
  if (!a) throw new AppError('NOT_FOUND', 'Account not found.');
  const e = requireEscrow();
  let o: Awaited<ReturnType<typeof e.order>>;
  let now: bigint;
  try {
    [o, now] = await Promise.all([e.order(orderId), e.chainNow()]);
  } catch {
    throw new AppError('UPSTREAM_UNAVAILABLE', 'The network is not responding. Please try again shortly.');
  }
  if (o.status === 0 || o.account.toLowerCase() !== getAddress(a.address).toLowerCase())
    throw new AppError('NOT_FOUND', 'Reload not found.');
  if (o.status !== OPEN) throw new AppError('CONFLICT', 'This reload is already settled.');
  if (now < o.deadline)
    throw new AppError('CONFLICT', 'This reload cannot be refunded yet.', 409, {
      deadline: o.deadline.toString(),
    });
  const data: Hex = encodeFunctionData({ abi: reloadEscrowAbi, functionName: 'refund', args: [orderId] });
  const p = await accountViewDeps.prepare(accountId, [{ to: e.address, value: 0n, data }], {
    purpose: 'refund',
  });
  return { prepId: p.id, userOp: p.userOp, hash: p.hash, challenge: p.challenge, sponsored: p.sponsored };
}
