import { and, eq, inArray } from 'drizzle-orm';
import { getAddress, zeroAddress } from 'viem';
import { db } from '../../db/client';
import { accounts, cards } from '../../db/schema';
import { AppError } from '../../lib/errors';
import { logger } from '../../lib/logger';
import { getRedis } from '../../lib/redis';
import { escrow } from '../reload/escrow';
import { allowCardOrder } from '../risk';
import { adapter } from './adapter';
import { sha256 } from './domain';
import { assertWritesAllowed, cardRefOf, FROZEN_MESSAGE, providerScope } from './settings';

export type CardRow = typeof cards.$inferSelect;
export type CardView = {
  id: string;
  last4: string | null;
  status: string;
  cardRef: string | null;
  /** Shown when reloads are paused (R15). */
  notice: string | null;
};

export const viewOf = (c: CardRow): CardView => ({
  id: c.id,
  last4: c.last4,
  status: c.status,
  cardRef: c.cardRef,
  notice: c.status === 'frozen' ? FROZEN_MESSAGE : null,
});

export async function cardOf(accountId: string): Promise<CardRow | undefined> {
  const [row] = await db.select().from(cards).where(eq(cards.accountId, accountId)).limit(1);
  return row;
}

async function requireCard(accountId: string): Promise<CardRow> {
  const row = await cardOf(accountId);
  if (!row?.providerCardId) throw new AppError('NOT_FOUND', 'You do not have a card yet.');
  return row;
}

/** One card per account at launch (R16): a second create returns the existing card. */
export async function createCard(
  accountId: string,
  ctx: { ipCountry: string | null } = { ipCountry: null },
): Promise<CardView> {
  const existing = await cardOf(accountId);
  if (existing) return viewOf(existing);
  // todo 16: geofence (a) and the BIN action: refuse before any supplier I/O
  const order = await allowCardOrder({ ...ctx, accountId });
  if (!order.ok)
    throw new AppError(
      order.reason === 'country' ? 'FORBIDDEN' : 'UPSTREAM_UNAVAILABLE',
      order.reason === 'country'
        ? 'Cards are not available in your region.'
        : 'New cards are paused. Please try again later.',
      order.reason === 'country' ? 403 : 503,
    );
  // R12: live mode with writes off refuses before any I/O
  assertWritesAllowed();
  const lock = `cards:create:${accountId}`;
  if ((await getRedis().set(lock, '1', 'EX', 60, 'NX')) !== 'OK')
    throw new AppError('CONFLICT', 'Your card is being created. Try again in a moment.');
  try {
    // deterministic key: a retried create can never issue a second card at the supplier
    const key = sha256(`hyvra.card.create:${providerScope()}:${accountId}`).slice(0, 48);
    const issued = await adapter().createCard(accountId, key);
    await db
      .insert(cards)
      .values({
        accountId,
        provider: providerScope(),
        providerCardId: issued.providerCardId,
        cardRef: cardRefOf(issued.providerCardId),
        status: issued.status,
        last4: issued.last4,
      })
      .onConflictDoNothing();
    const row = await cardOf(accountId);
    if (!row) throw new AppError('INTERNAL', 'card row missing after create', 500);
    await bindOne(row).catch((err) =>
      logger.warn({ cardId: row.id, err: (err as Error).message }, 'cards: bind deferred to the job'),
    );
    return viewOf(row);
  } finally {
    await getRedis().del(lock);
  }
}

export async function getCard(accountId: string): Promise<CardView | null> {
  const row = await cardOf(accountId);
  return row ? viewOf(row) : null;
}

/** Fresh passkey only (router). Never stored or logged; the router sets cache-control: no-store. */
export async function cardSecrets(accountId: string): Promise<{ hostedUrl?: string; encrypted?: string }> {
  const row = await requireCard(accountId);
  return adapter().cardSecrets(row.providerCardId as string);
}

/** Supplier freeze when supported; otherwise a soft freeze (R15). Either way reloads are refused. */
export async function freezeCard(accountId: string): Promise<CardView & { soft: boolean }> {
  const row = await requireCard(accountId);
  let soft = true;
  try {
    soft = (await adapter().freezeCard(row.providerCardId as string)) === 'unsupported';
  } catch (err) {
    logger.warn(
      { cardId: row.id, err: (err as Error).message },
      'cards: supplier freeze failed, soft freeze',
    );
  }
  const [updated] = await db.update(cards).set({ status: 'frozen' }).where(eq(cards.id, row.id)).returning();
  return { ...viewOf(updated as CardRow), soft };
}

export async function unfreezeCard(accountId: string): Promise<CardView> {
  const row = await requireCard(accountId);
  if (row.status !== 'frozen') return viewOf(row);
  const res = await adapter().unfreezeCard(row.providerCardId as string);
  if (res !== 'active' && res !== 'unsupported')
    throw new AppError('UPSTREAM_UNAVAILABLE', 'Try again shortly.');
  const [updated] = await db.update(cards).set({ status: 'issued' }).where(eq(cards.id, row.id)).returning();
  return viewOf(updated as CardRow);
}

const BOUND_KEY = 'cards:bound';

/** Binds the card's cardRef to its account on ReloadEscrow (filler key), once. */
export async function bindOne(row: CardRow): Promise<'bound' | 'already' | 'skipped'> {
  const e = escrow();
  if (!e || !row.cardRef) return 'skipped';
  if (await getRedis().sismember(BOUND_KEY, row.cardRef)) return 'already';
  const [acct] = await db
    .select({ address: accounts.address })
    .from(accounts)
    .where(eq(accounts.id, row.accountId));
  if (!acct) return 'skipped';
  const owner = await e.cardOwner(row.cardRef);
  if (owner !== zeroAddress) {
    if (getAddress(owner) !== getAddress(acct.address))
      logger.error({ cardId: row.id }, 'cards: cardRef bound to another account on chain');
    await getRedis().sadd(BOUND_KEY, row.cardRef);
    return 'already';
  }
  const r = await e.bindCard(row.cardRef, getAddress(acct.address));
  if (r.status !== 'success') throw new Error(`bindCard ${r.status}`);
  await getRedis().sadd(BOUND_KEY, row.cardRef);
  return 'bound';
}

/**
 * Promotes cards created as pending (izipay live issues 30-90 s after paid_pending_issue) to issued with their last4,
 * or to failed (izipay refunds a failed issue). Polls the supplier: there is no public webhook URL to rely on.
 */
export async function promotePending(max = 10): Promise<{ issued: number; failed: number }> {
  const out = { issued: 0, failed: 0 };
  const a = adapter();
  if (!a.cardStatus) return out;
  const rows = await db.select().from(cards).where(eq(cards.status, 'pending')).limit(max);
  for (const row of rows) {
    try {
      const s = await a.cardStatus(row.providerCardId as string);
      if (s.status === 'pending') continue;
      await db
        .update(cards)
        .set({ status: s.status, ...(s.last4 ? { last4: s.last4 } : {}) })
        .where(and(eq(cards.id, row.id), eq(cards.status, 'pending')));
      out[s.status]++;
    } catch (err) {
      logger.warn({ cardId: row.id, err: (err as Error).message }, 'cards: pending card check failed');
    }
  }
  return out;
}

/** Job: bind every issued card not yet bound (KEEP-1: one bad card never stops the pass). */
export async function bindPass(max = 50): Promise<{ bound: number; failed: number }> {
  await promotePending().catch((err) =>
    logger.warn({ err: (err as Error).message }, 'cards: pending promote pass failed'),
  );
  const rows = await db
    .select()
    .from(cards)
    .where(and(inArray(cards.status, ['issued', 'frozen'])))
    .limit(500);
  let bound = 0;
  let failed = 0;
  for (const row of rows) {
    if (bound + failed >= max) break;
    try {
      if ((await bindOne(row)) === 'bound') bound++;
    } catch (err) {
      failed++;
      logger.warn({ cardId: row.id, err: (err as Error).message }, 'cards: bind failed');
    }
  }
  return { bound, failed };
}
