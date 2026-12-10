#!/usr/bin/env bun
/**
 * Issue fee design 7: the owner's exit for a card payment in `review`. Moves ONE row from `review` to `refunded` (the
 * user was paid back) or back to `processing` (izipay delivered late; the worker then finishes it). Nothing else: any
 * other status or target is refused. Writes an audit_log line. Prints the row id and the new status only (no secrets).
 *
 *   bun scripts/card-pay-resolve.ts <payment-row-id> refunded|processing "<note>"
 */
import { and, eq } from 'drizzle-orm';
import { db } from '../src/db/client';
import { auditLog, cardPayments } from '../src/db/schema';

export const RESOLVE_TARGETS = ['refunded', 'processing'] as const;
export type ResolveTarget = (typeof RESOLVE_TARGETS)[number];

export async function resolveReview(
  rowId: string,
  to: string,
  note: string,
  q: typeof db = db,
): Promise<{ id: string; status: ResolveTarget }> {
  if (!(RESOLVE_TARGETS as readonly string[]).includes(to))
    throw new Error(`target must be one of ${RESOLVE_TARGETS.join(', ')}`);
  if (!/^[0-9a-f-]{36}$/i.test(rowId)) throw new Error('payment row id must be a uuid');
  if (!note.trim()) throw new Error('a note is required (who paid back or what izipay said)');
  const target = to as ResolveTarget;
  return q.transaction(async (tx) => {
    const now = new Date();
    const moved = await tx
      .update(cardPayments)
      .set({ status: target, updatedAt: now, ...(target === 'refunded' ? { doneAt: now } : {}) })
      .where(and(eq(cardPayments.id, rowId), eq(cardPayments.status, 'review')))
      .returning({ id: cardPayments.id });
    if (!moved.length) throw new Error('no payment row in review with that id');
    await tx.insert(auditLog).values({
      actor: 'owner-script',
      action: 'card_pay.resolve',
      subject: rowId,
      details: { to: target, note: note.slice(0, 500) },
    });
    return { id: rowId, status: target };
  });
}

if (import.meta.main) {
  const [rowId, to, note] = process.argv.slice(2);
  resolveReview(rowId ?? '', to ?? '', note ?? '')
    .then((r) => {
      console.log(`card payment ${r.id} -> ${r.status}`);
      process.exit(0);
    })
    .catch((e) => {
      console.error(`refused: ${(e as Error).message}`);
      process.exit(1);
    });
}
