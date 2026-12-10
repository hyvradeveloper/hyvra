import { createHash } from 'node:crypto';
import { sql } from 'drizzle-orm';
import type { Hex } from 'viem';
import type { CardholderEmail } from '../../config';
import { db } from '../../db/client';
import { cardEmails } from '../../db/schema';
import { sendAlert } from '../../lib/alerts';
import { AppError } from '../../lib/errors';
import { logger } from '../../lib/logger';
import { cardSettings } from './settings';

/**
 * Issue fee design section 8: the team cardholder email pool. The number users see is the 1-based list position.
 * The raw email is only ever sent to izipay; the database keeps the slot and sha256 of the lower-case email, and no API
 * answer carries an email.
 */

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];

export const PAUSED_MESSAGE = 'New cards are paused. Please try again later.';
const paused = () => new AppError('UPSTREAM_UNAVAILABLE', PAUSED_MESSAGE, 503);

export const emailHash = (email: string): Hex =>
  `0x${createHash('sha256').update(email.trim().toLowerCase()).digest('hex')}`;

export const emailPool = (): CardholderEmail[] => cardSettings.cardholderEmails;
export const poolEntry = (slot: number): CardholderEmail | undefined =>
  emailPool().find((e) => e.slot === slot);

/** Advisory lock id for every slot pick (one transaction at a time). */
const POOL_LOCK = 0x68797672; // "hyvr"

/**
 * Every stored slot and hash must match the list (an edited or moved email would put new cards, and their codes, on the
 * wrong inbox). On a mismatch new cards are refused with a critical alert; the rest of the API keeps running.
 */
export async function assertPoolMatches(q: Pick<Tx, 'execute'> = db): Promise<void> {
  const stored = (await q.execute(sql`
    select slot, email_hash as hash from ${cardEmails} group by slot, email_hash
  `)) as unknown as { slot: number; hash: Buffer }[];
  const openSlots = (await q.execute(sql`
    select distinct email_slot as slot from card_payments
    where kind = 'issue' and email_slot is not null and status in ('invoiced', 'deposited', 'processing', 'review')
  `)) as unknown as { slot: number }[];
  const bad: number[] = [];
  for (const r of stored) {
    const e = poolEntry(Number(r.slot));
    const hex = `0x${Buffer.from(r.hash).toString('hex')}`;
    if (!e || emailHash(e.email) !== hex) bad.push(Number(r.slot));
  }
  for (const r of openSlots) if (!poolEntry(Number(r.slot))) bad.push(Number(r.slot));
  if (bad.length) {
    await sendAlert(
      'card_email:mismatch',
      'critical',
      'card_email:mismatch: the cardholder email list changed under issued cards; new cards refused',
      {
        slots: [...new Set(bad)].sort(),
      },
    );
    throw paused();
  }
}

/** Boot check: logs and alerts a mismatch, never throws (card.create refuses while it lasts). */
export async function checkEmailPoolAtBoot(): Promise<boolean> {
  try {
    await assertPoolMatches();
    return true;
  } catch (err) {
    logger.error({ err: (err as Error).message }, 'cards: email pool check failed at boot');
    return false;
  }
}

/**
 * Run by the API and the worker at start (bin/server.ts, bin/worker.ts). Live izipay with no active cardholder email
 * has no inbox to issue cards under: throws, and the process exits 1 (fail closed, never serve card.create). Otherwise
 * runs the pool match check (a mismatch alerts; new cards stay refused until it is fixed).
 */
export async function cardPoolBootCheck(): Promise<boolean> {
  if (cardSettings.mode === 'live' && !emailPool().some((e) => e.active))
    throw new Error(
      'IZIPAY_MODE=live with no active cardholder email (IZIPAY_CARDHOLDER_EMAILS): refusing to start',
    );
  return checkEmailPoolAtBoot();
}

/**
 * Picks the least used active slot (cards plus open issue payments plus attempts not yet replaced by a payment row or
 * a card with its email row: an attempt that already holds an izipay card still counts until that row exists), lowest number
 * on a tie, inside one transaction under an advisory lock, and lets `record` write the attempt with the slot in that
 * same transaction, so concurrent picks see each other.
 */
export async function pickEmailSlot(record: (tx: Tx, slot: number) => Promise<void>): Promise<number> {
  return db.transaction(async (tx) => {
    await tx.execute(sql`select pg_advisory_xact_lock(${POOL_LOCK})`);
    await assertPoolMatches(tx);
    const active = emailPool().filter((e) => e.active);
    if (!active.length) throw paused();
    const rows = (await tx.execute(sql`
      select slot, count(*)::int as n from (
        select slot from ${cardEmails}
        union all
        select email_slot as slot from card_payments
          where kind = 'issue' and email_slot is not null and status in ('invoiced', 'deposited', 'processing', 'review')
        union all
        select (value->>'emailSlot')::int as slot from kv
          where key like 'cards:issue:%' and value ? 'emailSlot' and jsonb_typeof(value->'emailSlot') = 'number'
            and not exists (select 1 from card_payments p where p.izipay_card_id = kv.value->>'providerCardId')
            and not exists (
              select 1 from cards c join card_emails e on e.card_id = c.id
                where c.provider_card_id = kv.value->>'providerCardId'
            )
      ) used group by slot
    `)) as unknown as { slot: number; n: number }[];
    const used = new Map(rows.map((r) => [Number(r.slot), Number(r.n)]));
    const cap = cardSettings.cardsPerEmail;
    const open = active.filter((e) => cap === 0 || (used.get(e.slot) ?? 0) < cap);
    if (!open.length) {
      await sendAlert(
        'card_email:full',
        'critical',
        'card_email:full: every active cardholder email is full; new cards paused',
        {
          emails: active.length,
          perEmail: cap,
        },
      );
      throw paused();
    }
    open.sort((a, b) => (used.get(a.slot) ?? 0) - (used.get(b.slot) ?? 0) || a.slot - b.slot);
    const slot = (open[0] as CardholderEmail).slot;
    await record(tx, slot);
    return slot;
  });
}

/** Written with the card row: which slot (and the hash of its email) a card was issued under. */
export async function recordCardEmail(
  q: Pick<Tx, 'insert'>,
  cardId: string,
  slot: number | null,
): Promise<void> {
  if (slot === null) return;
  const e = poolEntry(slot);
  if (!e) return;
  await q
    .insert(cardEmails)
    .values({ cardId, slot, emailHash: emailHash(e.email) })
    .onConflictDoNothing();
}
