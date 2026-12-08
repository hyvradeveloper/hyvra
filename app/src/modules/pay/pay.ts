import { eq } from 'drizzle-orm';
import {
  type Address,
  encodeFunctionData,
  erc20Abi,
  getAddress,
  type Hex,
  isAddressEqual,
  zeroAddress,
} from 'viem';
import { config } from '../../config';
import { db } from '../../db/client';
import { accounts } from '../../db/schema';
import { AppError } from '../../lib/errors';
import { publicClient } from '../../lib/viem';
import type { UnsignedUserOp } from '../accounts/userop';
import { allowFundingSource } from '../risk';
import { numberDeps, parseNumber } from './numbers';

/** "0x12…ab34": the payer never gets the recipient's full address (R3). */
export const maskAddress = (a: string) => `${a.slice(0, 4)}…${a.slice(-4)}`.toLowerCase();

export const payDeps = {
  usdc: (): Address => getAddress(config.USDC_ADDRESS),
  async usdcBalance(a: Address): Promise<bigint> {
    return publicClient.readContract({
      address: payDeps.usdc(),
      abi: erc20Abi,
      functionName: 'balanceOf',
      args: [a],
    });
  },
};

/** The on-chain owner of `number`, only when it is a Hyvra account we know (a number registered by any other address is not payable). */
async function resolve(number: string) {
  const onChain = await numberDeps.accountOf(number);
  if (onChain === zeroAddress) return null;
  const [row] = await db
    .select({ id: accounts.id, address: accounts.address, frozen: accounts.frozen })
    .from(accounts)
    .where(eq(accounts.address, onChain.toLowerCase() as Hex));
  return row ? { ...row, address: getAddress(onChain) } : null;
}

/** R3: found or not, plus the masked address. Callers rate limit it (20/min per account, 60/min per IP /64). */
export async function lookup(input: string): Promise<{ found: boolean; display?: string }> {
  const n = parseNumber(input);
  if (!n) throw new AppError('VALIDATION', 'A Hyvra number has 8 digits.');
  const r = await resolve(n);
  return r ? { found: true, display: maskAddress(r.address) } : { found: false };
}

export const MAX_NOTE = 140;

/**
 * R4, R5: USDC.transfer(owner of `number` read from NumberRegistry now, amount) from the payer's account, sponsored
 * under purpose `pay` (R6, unsponsored fallback from prepareUserOp). The registry has no pay-by-number function and
 * a number never changes owner (no transfer, no admin), so the build-time resolution is final.
 */
export async function buildPay(
  fromAccountId: string,
  number: string,
  amountMicros: bigint,
  note?: string,
): Promise<{
  prepId: string;
  userOp: UnsignedUserOp;
  hash: Hex;
  challenge: string;
  sponsored: boolean;
  notice?: { code: string; message: string };
  recipient: { number: string; display: string };
}> {
  if (amountMicros <= 0n) throw new AppError('VALIDATION', 'Enter an amount above zero.');
  if (note !== undefined && note.length > MAX_NOTE) throw new AppError('VALIDATION', 'The note is too long.');
  const n = parseNumber(number);
  if (!n) throw new AppError('VALIDATION', 'A Hyvra number has 8 digits.');
  const [payer] = await db
    .select({ address: accounts.address, frozen: accounts.frozen })
    .from(accounts)
    .where(eq(accounts.id, fromAccountId));
  if (!payer) throw new AppError('NOT_FOUND', 'Account not found.');
  if (payer.frozen) throw new AppError('FORBIDDEN', 'Your account is frozen. Payments are paused.');
  const to = await resolve(n);
  if (!to) throw new AppError('NOT_FOUND', 'No Hyvra account has that number.');
  if (isAddressEqual(to.address, getAddress(payer.address)))
    throw new AppError('VALIDATION', 'You cannot pay yourself.');
  if (to.frozen) throw new AppError('FORBIDDEN', 'This account cannot receive payments right now.');
  const screen = await allowFundingSource(to.address, to.id);
  if (!screen.ok) throw new AppError('FORBIDDEN', 'This account cannot receive payments right now.');
  if ((await payDeps.usdcBalance(getAddress(payer.address))) < amountMicros)
    throw new AppError('INSUFFICIENT_BALANCE', 'Your available balance is too low for this payment.');
  const call = {
    to: payDeps.usdc(),
    value: 0n,
    data: encodeFunctionData({ abi: erc20Abi, functionName: 'transfer', args: [to.address, amountMicros] }),
  };
  const r = await numberDeps.prepare(fromAccountId, [call], { purpose: 'pay' });
  return {
    prepId: r.id,
    userOp: r.userOp,
    hash: r.hash,
    challenge: r.challenge,
    sponsored: r.sponsored,
    ...(r.notice ? { notice: r.notice } : {}),
    recipient: { number: n, display: maskAddress(to.address) },
  };
}
