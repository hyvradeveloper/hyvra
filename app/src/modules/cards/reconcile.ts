import { and, asc, count, eq, gt, inArray } from 'drizzle-orm';
import { db } from '../../db/client';
import { cardBalances, cards, cardTxns } from '../../db/schema';
import { logger } from '../../lib/logger';
import { getRedis } from '../../lib/redis';
import { adapter } from './adapter';
import { cardSettings } from './settings';

const CURSOR = 'cards:sync:cursor';

/**
 * Pulls card transactions and balances into card_txns and card_balances (R17). At most CARD_SYNC_MAX_PER_PASS cards
 * per pass, in id order from a rotating cursor, so every card is reached and a large card count never floods the
 * supplier (KEEP-3). Amounts: micros, credits positive and debits negative.
 */
export async function syncPass(now = new Date()): Promise<{ synced: number; skipped: number }> {
  const max = cardSettings.syncMaxPerPass;
  const redis = getRedis();
  const cursor = (await redis.get(CURSOR)) ?? '00000000-0000-0000-0000-000000000000';
  const live = inArray(cards.status, ['issued', 'frozen']);
  let batch = await db
    .select()
    .from(cards)
    .where(and(live, gt(cards.id, cursor)))
    .orderBy(asc(cards.id))
    .limit(max);
  if (batch.length < max) {
    const seen = new Set(batch.map((c) => c.id));
    const wrap = await db
      .select()
      .from(cards)
      .where(live)
      .orderBy(asc(cards.id))
      .limit(max - batch.length);
    batch = [...batch, ...wrap.filter((c) => !seen.has(c.id))];
  }
  let synced = 0;
  let skipped = 0;
  for (const card of batch) {
    try {
      if (!card.providerCardId) throw new Error('no provider card id');
      const [{ n } = { n: 0 }] = await db
        .select({ n: count() })
        .from(cardTxns)
        .where(eq(cardTxns.cardId, card.id));
      const txns = await adapter().transactions(card.providerCardId, Number(n));
      if (txns.length > 0)
        await db
          .insert(cardTxns)
          .values(
            txns.map((t) => ({
              id: `${card.provider}:${t.providerTxnId}`,
              cardId: card.id,
              at: t.at,
              amount: (t.direction === 'credit' ? t.amountMicros : -t.amountMicros).toString(),
              currency: t.currency,
              mcc: t.mcc,
              merchant: t.merchant,
              status: t.status,
            })),
          )
          .onConflictDoNothing();
      const bal = await adapter().getCardBalance(card.providerCardId);
      await db
        .insert(cardBalances)
        .values({ cardId: card.id, at: now, balance: bal.balanceMicros.toString() })
        .onConflictDoNothing();
      synced++;
    } catch (err) {
      skipped++;
      logger.warn({ cardId: card.id, err: (err as Error).message }, 'cards: sync skipped');
    }
  }
  const last = batch.at(-1);
  if (last) await redis.set(CURSOR, last.id);
  return { synced, skipped };
}
