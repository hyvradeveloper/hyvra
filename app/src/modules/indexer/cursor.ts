import { eq, sql } from 'drizzle-orm';
import { kv } from '../../db/schema';
import type { Tx } from '../../db/types';

export const CURSOR_KEY = 'indexer:cursor';
export const STATUS_KEY = 'indexer:status';
/** Block hashes kept for reorg detection: a reorg deeper than this halts the indexer (alert). */
export const RECENT_KEEP = 64;

export type BlockRef = { number: number; hash: string };
/** `last`: highest block applied (provisionally when within INDEXER_CONFIRMATIONS of the head). */
export type Cursor = { last: number; recent: BlockRef[] };

export function initialCursor(deployBlock: number): Cursor {
  return { last: deployBlock - 1, recent: [] };
}

export async function readCursor(db: Tx, deployBlock: number): Promise<Cursor> {
  const [row] = await db.select({ value: kv.value }).from(kv).where(eq(kv.key, CURSOR_KEY));
  const v = row?.value as Partial<Cursor> | undefined;
  if (!v || typeof v.last !== 'number' || v.last < deployBlock - 1) return initialCursor(deployBlock);
  return { last: v.last, recent: Array.isArray(v.recent) ? v.recent : [] };
}

export async function writeCursor(db: Tx, cursor: Cursor): Promise<void> {
  const value = { last: cursor.last, recent: cursor.recent.slice(-RECENT_KEEP) };
  await db
    .insert(kv)
    .values({ key: CURSOR_KEY, value })
    .onConflictDoUpdate({ target: kv.key, set: { value, updatedAt: sql`now()` } });
}

/** Add a block hash to the window (dropping any entry at or above its number), keep the newest RECENT_KEEP. */
export function pushRecent(recent: BlockRef[], ref: BlockRef): BlockRef[] {
  return [...recent.filter((r) => r.number < ref.number), ref].slice(-RECENT_KEEP);
}

export type IndexerStatus = { head: number; headAt: string; last: number; at: string };

export async function writeStatus(db: Tx, s: IndexerStatus): Promise<void> {
  await db
    .insert(kv)
    .values({ key: STATUS_KEY, value: s })
    .onConflictDoUpdate({ target: kv.key, set: { value: s, updatedAt: sql`now()` } });
}

/** For the API: `stale` when the head has not moved for 10 s; `lagMs` since the last indexer pass. */
export async function readStatus(db: Tx, now = new Date()) {
  const [row] = await db.select({ value: kv.value }).from(kv).where(eq(kv.key, STATUS_KEY));
  const s = row?.value as IndexerStatus | undefined;
  if (!s) return { head: null, last: null, stale: true, lagMs: null };
  return {
    head: s.head,
    last: s.last,
    stale: now.getTime() - Date.parse(s.headAt) > 10_000,
    lagMs: now.getTime() - Date.parse(s.at),
  };
}
