import { randomUUID } from 'node:crypto';
import { eq } from 'drizzle-orm';
import {
  type Address,
  encodeAbiParameters,
  encodeFunctionData,
  erc20Abi,
  getAddress,
  type Hex,
  keccak256,
} from 'viem';
import { db } from '../../db/client';
import { accounts, cards } from '../../db/schema';
import { AppError } from '../../lib/errors';
import { publicClient } from '../../lib/viem';
import { reloadEscrowAbi } from '../../shared/abi';
import { prepareUserOp, type SponsorNotice } from '../accounts/service';
import type { Call, UnsignedUserOp } from '../accounts/userop';
import { microsToDecimal } from '../cards/domain';
import { FROZEN_MESSAGE } from '../cards/settings';
import { allowReload } from '../risk';
import { requireEscrow } from './escrow';
import { quoteReload, type ReloadQuote } from './quote';

export const buildDeps = {
  prepare: prepareUserOp,
  /** The account's current USDC allowance to the escrow (on chain). */
  allowance: (usdc: Address, owner: Address, spender: Address): Promise<bigint> =>
    publicClient.readContract({
      address: usdc,
      abi: erc20Abi,
      functionName: 'allowance',
      args: [owner, spender],
    }),
};

/** orderRef = keccak256(abi.encode(accountId, cardId, uuidv4)); it is also the supplier idempotency key. */
export const orderRefOf = (accountId: string, cardId: string, nonce: string = randomUUID()): Hex =>
  keccak256(
    encodeAbiParameters(
      [{ type: 'string' }, { type: 'string' }, { type: 'string' }],
      [accountId, cardId, nonce],
    ),
  );

/**
 * One UserOp, batch [USDC.approve(escrow, amount + fee), ReloadEscrow.open(cardRef, amount, orderRef)] (R3), only for
 * an issued card owned by the session's account (R4). The approve is the exact total, never max, and it is added only
 * when the current allowance is below the total: auto-reload (todo 13) holds a standing max approval, and a manual
 * reload that re-approved the exact total would lower it, so the keeper would then skip with reason "allowance".
 */
export async function buildReload(
  accountId: string,
  cardId: string,
  amountMicros: bigint,
  auto: boolean,
  ctx: { ipCountry: string | null } = { ipCountry: null },
): Promise<{
  prepId: string;
  userOp: UnsignedUserOp;
  hash: Hex;
  orderRef: Hex;
  challenge: string;
  sponsored: boolean;
  /** Why the op is not sponsored (quota, paused, the BACKLOG 56 reload gate); absent when sponsored. */
  notice?: SponsorNotice;
  quote: ReloadQuote;
}> {
  const [card] = await db.select().from(cards).where(eq(cards.id, cardId));
  if (!card || card.accountId !== accountId) throw new AppError('FORBIDDEN', 'This card is not yours.');
  if (card.status === 'frozen') throw new AppError('CONFLICT', `${FROZEN_MESSAGE}.`);
  if (card.status !== 'issued' || !card.cardRef)
    throw new AppError('CONFLICT', 'Your card is not ready yet.');
  const [acct] = await db
    .select({ frozen: accounts.frozen, address: accounts.address })
    .from(accounts)
    .where(eq(accounts.id, accountId));
  if (!acct || acct.frozen) throw new AppError('FORBIDDEN', 'Reloads are paused for this account.');
  // todo 16: screening, program state and the velocity mirror refuse before anything is built
  const risk = await allowReload(accountId, amountMicros, ctx);
  if (!risk.ok) {
    if (risk.reason === 'velocity_day' || risk.reason === 'velocity_global') {
      const left = microsToDecimal(risk.leftMicros ?? 0n).replace(/\.?0+$/, '') || '0';
      throw new AppError(
        'VALIDATION',
        risk.reason === 'velocity_day'
          ? `You can reload ${left} USDC more today.`
          : `Reloads are near today's limit: ${left} USDC left for everyone.`,
        400,
        { leftMicros: (risk.leftMicros ?? 0n).toString() },
      );
    }
    if (risk.reason === 'program_paused')
      throw new AppError('UPSTREAM_UNAVAILABLE', 'Reloads are paused. Please try again later.', 503);
    // BACKLOG 49: the inflow screen could not read; retryable, nothing is frozen
    if (risk.reason === 'screening_unavailable')
      throw new AppError(
        'UPSTREAM_UNAVAILABLE',
        'We could not finish a safety check. Please try again in a minute.',
        503,
      );
    throw new AppError('FORBIDDEN', 'Reloads are paused for this account.');
  }
  const quote = await quoteReload(accountId, amountMicros);
  const e = requireEscrow();
  const usdc = await e.usdc();
  const orderRef = orderRefOf(accountId, cardId);
  const allowance = await buildDeps.allowance(usdc, getAddress(acct.address), e.address);
  const calls: Call[] = [];
  if (allowance < quote.totalMicros)
    calls.push({
      to: usdc,
      value: 0n,
      data: encodeFunctionData({
        abi: erc20Abi,
        functionName: 'approve',
        args: [e.address, quote.totalMicros],
      }),
    });
  calls.push({
    to: e.address,
    value: 0n,
    data: encodeFunctionData({
      abi: reloadEscrowAbi,
      functionName: 'open',
      args: [card.cardRef, amountMicros, orderRef],
    }),
  });
  const p = await buildDeps.prepare(accountId, calls, { purpose: auto ? 'reload' : 'reload' });
  return {
    prepId: p.id,
    userOp: p.userOp,
    hash: p.hash,
    orderRef,
    challenge: p.challenge,
    sponsored: p.sponsored,
    ...(p.notice ? { notice: p.notice } : {}),
    quote,
  };
}
