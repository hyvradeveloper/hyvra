import { eq, sql } from 'drizzle-orm';
import { epochFiles, epochs } from '../../db/schema';
import type { Tx } from '../../db/types';
import { AppError } from '../../lib/errors';

export type EpochStatus = 'draft' | 'posted' | 'published' | 'vetoed';
export type EpochWriter = 'runner' | 'indexer';

/**
 * R12 (todo 14) and BACKLOG 74: the ONLY allowed epochs.status edges, each with the one writer that owns it. Status only
 * moves forward. The runner owns every edge it causes (it commits after its own receipt and knows the app epoch); the
 * indexer owns only published -> vetoed, a guardian veto that lands after the run finished. EpochPosted is audit-only
 * in the indexer, so a replayed Posted log can never move published back to posted nor collide with draft -> posted.
 */
export const EPOCH_TRANSITIONS: Readonly<
  Record<string, Readonly<Partial<Record<EpochStatus, EpochWriter>>>>
> = {
  '': { draft: 'runner' },
  draft: { posted: 'runner' },
  posted: { published: 'runner', vetoed: 'runner' },
  published: { vetoed: 'indexer' },
  vetoed: {},
};

/** The writer that owns `from -> to`, or null when the edge is not allowed. */
export function ownerOf(from: string | null, to: string): EpochWriter | null {
  return EPOCH_TRANSITIONS[from ?? '']?.[to as EpochStatus] ?? null;
}

export function assertTransition(from: string | null, to: string, by: EpochWriter = 'runner'): void {
  const owner = ownerOf(from, to);
  if (owner !== by)
    throw new AppError(
      'CONFLICT',
      owner
        ? `epoch status ${from ?? 'none'} -> ${to} belongs to the ${owner}`
        : `epoch status ${from ?? 'none'} -> ${to} is not allowed`,
    );
}

/** Locks the row, then reads it: the status every writer checks its edge against. */
export async function lockStatus(q: Tx, epoch: number): Promise<string | null> {
  const [row] = await q
    .select({ status: epochs.status })
    .from(epochs)
    .where(eq(epochs.epoch, epoch))
    .for('update');
  return row?.status ?? null;
}

export async function setStatus(
  q: Tx,
  epoch: number,
  to: EpochStatus,
  by: EpochWriter = 'runner',
): Promise<void> {
  assertTransition(await lockStatus(q, epoch), to, by);
  await q.update(epochs).set({ status: to }).where(eq(epochs.epoch, epoch));
}

/** App epoch whose published file went on chain as `chainEpoch` (they drift apart after a no-root run). */
export async function appEpochOf(q: Tx, chainEpoch: number): Promise<number | null> {
  const [row] = await q
    .select({ epoch: epochFiles.epoch })
    .from(epochFiles)
    .where(sql`(${epochFiles.body} -> 'onchain' ->> 'chainEpoch')::int = ${chainEpoch}`);
  return row?.epoch ?? null;
}
