import { randomUUID } from 'node:crypto';
import { eq } from 'drizzle-orm';
import { encodeAbiParameters, encodeFunctionData, erc20Abi, type Hex, keccak256 } from 'viem';
import { db } from '../../db/client';
import { accounts, cards } from '../../db/schema';
import { AppError } from '../../lib/errors';
import { reloadEscrowAbi } from '../../shared/abi';
import { prepareUserOp } from '../accounts/service';
import type { Call, UnsignedUserOp } from '../accounts/userop';
import { FROZEN_MESSAGE } from '../cards/settings';
import { requireEscrow } from './escrow';
import { quoteReload, type ReloadQuote } from './quote';

export const buildDeps = { prepare: prepareUserOp };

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
 * an issued card owned by the session's account (R4). The approve is the exact total, never max.
 */
export async function buildReload(
  accountId: string,
  cardId: string,
  amountMicros: bigint,
  auto: boolean,
): Promise<{
  prepId: string;
  userOp: UnsignedUserOp;
  hash: Hex;
  orderRef: Hex;
  challenge: string;
  sponsored: boolean;
  quote: ReloadQuote;
}> {
  const [card] = await db.select().from(cards).where(eq(cards.id, cardId));
  if (!card || card.accountId !== accountId) throw new AppError('FORBIDDEN', 'This card is not yours.');
  if (card.status === 'frozen') throw new AppError('CONFLICT', `${FROZEN_MESSAGE}.`);
  if (card.status !== 'issued' || !card.cardRef)
    throw new AppError('CONFLICT', 'Your card is not ready yet.');
  const [acct] = await db
    .select({ frozen: accounts.frozen })
    .from(accounts)
    .where(eq(accounts.id, accountId));
  if (!acct || acct.frozen) throw new AppError('FORBIDDEN', 'Reloads are paused for this account.');
  const quote = await quoteReload(accountId, amountMicros);
  const e = requireEscrow();
  const usdc = await e.usdc();
  const orderRef = orderRefOf(accountId, cardId);
  const calls: Call[] = [
    {
      to: usdc,
      value: 0n,
      data: encodeFunctionData({
        abi: erc20Abi,
        functionName: 'approve',
        args: [e.address, quote.totalMicros],
      }),
    },
    {
      to: e.address,
      value: 0n,
      data: encodeFunctionData({
        abi: reloadEscrowAbi,
        functionName: 'open',
        args: [card.cardRef, amountMicros, orderRef],
      }),
    },
  ];
  const p = await buildDeps.prepare(accountId, calls, { purpose: auto ? 'reload' : 'reload' });
  return {
    prepId: p.id,
    userOp: p.userOp,
    hash: p.hash,
    orderRef,
    challenge: p.challenge,
    sponsored: p.sponsored,
    quote,
  };
}
