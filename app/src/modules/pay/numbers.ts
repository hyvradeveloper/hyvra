import { randomBytes } from 'node:crypto';
import { eq } from 'drizzle-orm';
import { type Address, encodeFunctionData, getAddress, type Hex, zeroAddress } from 'viem';
import { db } from '../../db/client';
import { accounts } from '../../db/schema';
import { requireAddress } from '../../lib/contracts';
import { AppError } from '../../lib/errors';
import { getRedis } from '../../lib/redis';
import { publicClient } from '../../lib/viem';
import { numberRegistryAbi } from '../../shared/abi';
import { prepareUserOp } from '../accounts/service';
import { releaseSponsor } from '../accounts/sponsor';
import type { UnsignedUserOp } from '../accounts/userop';

/**
 * Todo 17 R1, R2: 8-digit pay-a-user numbers. The range is the NumberRegistry's own (MIN 10,000,000 to MAX 99,999,999,
 * todo 05): a number never has a leading zero, so it is always 8 digits on chain and in `accounts.number`.
 */
export const NUMBER_MIN = 10_000_000;
export const NUMBER_MAX = 99_999_999;
const SPAN = NUMBER_MAX - NUMBER_MIN + 1; // 90,000,000
/** Largest multiple of SPAN below 2^32: draws at or above it are rejected (no modulo bias). */
const LIMIT = Math.floor(2 ** 32 / SPAN) * SPAN;
/** A picked number is held this long so two concurrent claims never pick the same one (PREP_TTL_S plus margin). */
export const PICK_HOLD_SEC = 300;
export const NUMBER_TAKEN_RETRY = 'NUMBER_TAKEN_RETRY';

/** Uniform draw in [NUMBER_MIN, NUMBER_MAX] from a crypto source, by rejection sampling. */
export function drawNumber(bytes: (n: number) => Buffer = randomBytes): number {
  for (;;) {
    const u = bytes(4).readUInt32BE(0);
    if (u < LIMIT) return NUMBER_MIN + (u % SPAN);
  }
}

export const isNumber = (s: string) => /^[1-9]\d{7}$/.test(s);
/** "HYVRA-12345678", "12345678" or "1234 5678" -> "12345678"; null for anything else. */
export function parseNumber(input: string): string | null {
  const s = input
    .trim()
    .toUpperCase()
    .replace(/^HYVRA-/, '')
    .replace(/[\s-]/g, '');
  return isNumber(s) ? s : null;
}

/** Chain reads and the UserOp builder, replaceable in tests. */
export const numberDeps = {
  draw: () => drawNumber(),
  registry: (): Address => requireAddress('numbers'),
  async accountOf(n: string): Promise<Address> {
    return (await publicClient.readContract({
      address: numberDeps.registry(),
      abi: numberRegistryAbi,
      functionName: 'accountOf',
      args: [Number(n)],
    })) as Address;
  },
  async numberOf(a: Address): Promise<number> {
    return Number(
      await publicClient.readContract({
        address: numberDeps.registry(),
        abi: numberRegistryAbi,
        functionName: 'numberOf',
        args: [a],
      }),
    );
  },
  prepare: prepareUserOp,
};

const holdKey = (n: string) => `pay:num:${n}`;

/** R1: a crypto-random number that is free in accounts.number, free on chain and not held by another pick. */
export async function pickFreeNumber(): Promise<string> {
  for (let i = 0; i < 20; i++) {
    const n = String(numberDeps.draw());
    if (!isNumber(n)) throw new Error('draw out of range');
    const [row] = await db.select({ id: accounts.id }).from(accounts).where(eq(accounts.number, n));
    if (row) continue;
    if ((await numberDeps.accountOf(n)) !== zeroAddress) continue;
    if ((await getRedis().set(holdKey(n), '1', 'EX', PICK_HOLD_SEC, 'NX')) !== 'OK') continue;
    return n;
  }
  throw new AppError('NO_CAPACITY', 'Could not find a free number. Try again.');
}

/**
 * R1, R2: the UserOp `NumberRegistry.register(number)` from the account (sponsored under purpose `number`). One number
 * per account: refused when the index or the chain already has one. If the number is taken between pick and build,
 * the call fails with NUMBER_TAKEN_RETRY and the next build picks another (the taken one is no longer free on chain).
 */
export async function buildClaimNumber(accountId: string): Promise<{
  prepId: string;
  userOp: UnsignedUserOp;
  hash: Hex;
  number: string;
  challenge: string;
  sponsored: boolean;
  notice?: { code: string; message: string };
}> {
  const [acct] = await db
    .select({ address: accounts.address, number: accounts.number, frozen: accounts.frozen })
    .from(accounts)
    .where(eq(accounts.id, accountId));
  if (!acct) throw new AppError('NOT_FOUND', 'Account not found.');
  if (acct.number) throw new AppError('CONFLICT', 'This account already has a number.');
  if ((await numberDeps.numberOf(getAddress(acct.address))) !== 0)
    throw new AppError('CONFLICT', 'This account already has a number.');
  const number = await pickFreeNumber();
  const call = {
    to: numberDeps.registry(),
    value: 0n,
    data: encodeFunctionData({ abi: numberRegistryAbi, functionName: 'register', args: [Number(number)] }),
  };
  const taken = new AppError('CONFLICT', `${NUMBER_TAKEN_RETRY}: that number was just taken. Try again.`);
  let r: Awaited<ReturnType<typeof prepareUserOp>>;
  try {
    r = await numberDeps.prepare(accountId, [call], { purpose: 'number' });
  } catch (err) {
    if ((await numberDeps.accountOf(number)) !== zeroAddress) throw taken;
    throw err;
  }
  // the bundler's simulation may not surface the revert; read the registry once more before handing the op out
  if ((await numberDeps.accountOf(number)) !== zeroAddress) {
    await releaseSponsor(r.id);
    throw taken;
  }
  return {
    prepId: r.id,
    userOp: r.userOp,
    hash: r.hash,
    number,
    challenge: r.challenge,
    sponsored: r.sponsored,
    ...(r.notice ? { notice: r.notice } : {}),
  };
}
