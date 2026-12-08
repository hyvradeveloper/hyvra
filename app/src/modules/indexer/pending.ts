import { type AnyColumn, and, desc, eq, gt, type SQL } from 'drizzle-orm';
import type { PgTable } from 'drizzle-orm/pg-core';
import {
  accounts,
  auditLog,
  epochs,
  floats,
  hyperLinks,
  indexedLogs,
  reloadOrders,
  rewardLeaves,
  usdcInflows,
} from '../../db/schema';
import type { Tx } from '../../db/types';
import { dec, enc } from './codec';

/**
 * The undo journal for provisionally applied logs. Every handler snapshots
 * the rows it is about to change; a reorg restores the snapshots newest first and deletes the journal rows.
 */

type Entry = { table: PgTable; cols: Record<string, AnyColumn>; key: readonly string[] };
const col = (t: PgTable) => t as unknown as Record<string, AnyColumn>;
export const JOURNAL_TABLES = {
  reload_orders: { table: reloadOrders, cols: col(reloadOrders), key: ['id'] },
  epochs: { table: epochs, cols: col(epochs), key: ['epoch'] },
  reward_leaves: { table: rewardLeaves, cols: col(rewardLeaves), key: ['epoch', 'accountId', 'route'] },
  hyper_links: { table: hyperLinks, cols: col(hyperLinks), key: ['accountId'] },
  accounts: { table: accounts, cols: col(accounts), key: ['id'] },
  audit_log: { table: auditLog, cols: col(auditLog), key: ['id'] },
  floats: { table: floats, cols: col(floats), key: ['chain', 'asset', 'balance', 'at'] },
  usdc_inflows: { table: usdcInflows, cols: col(usdcInflows), key: ['chainId', 'txHash', 'logIndex'] },
} as const satisfies Record<string, Entry>;
export type JournalTable = keyof typeof JOURNAL_TABLES;

/** Row state before a change: `before: null` means the row did not exist (undo deletes it). */
export type Undo = {
  table: JournalTable;
  key: Record<string, unknown>;
  before: Record<string, unknown> | null;
};

function where(e: Entry, key: Record<string, unknown>): SQL {
  const parts = Object.entries(key).map(([k, v]) => {
    const c = e.cols[k];
    if (!c) throw new Error(`journal: unknown column ${k}`);
    return eq(c, v);
  });
  const w = and(...parts);
  if (!w) throw new Error('journal: empty key');
  return w;
}

/** Snapshot the row at `key` before a handler changes it. */
export async function snapshot(tx: Tx, table: JournalTable, key: Record<string, unknown>): Promise<Undo> {
  const e = JOURNAL_TABLES[table];
  const [row] = await tx.select().from(e.table).where(where(e, key));
  return { table, key, before: row ? (row as Record<string, unknown>) : null };
}

/** Restore one snapshot. */
export async function applyUndo(tx: Tx, u: Undo): Promise<void> {
  const e = JOURNAL_TABLES[u.table];
  if (!u.before) {
    await tx.delete(e.table).where(where(e, u.key));
    return;
  }
  const existing = await tx.select().from(e.table).where(where(e, u.key));
  if (existing.length > 0) await tx.update(e.table).set(u.before).where(where(e, u.key));
  else await tx.insert(e.table).values(u.before);
}

export const encodeUndo = (undo: Undo[]) => enc(undo);
export const decodeUndo = (v: unknown) => (dec(v) ?? []) as Undo[];

/** Roll back every log applied above `ancestor` (newest first) and forget them. Runs in the caller's transaction. */
export async function rollbackAbove(tx: Tx, chainId: number, ancestor: number): Promise<number> {
  const rows = await tx
    .select()
    .from(indexedLogs)
    .where(and(eq(indexedLogs.chainId, chainId), gt(indexedLogs.blockNumber, ancestor)))
    .orderBy(desc(indexedLogs.blockNumber), desc(indexedLogs.logIndex));
  for (const r of rows) for (const u of [...decodeUndo(r.undo)].reverse()) await applyUndo(tx, u);
  await tx
    .delete(indexedLogs)
    .where(and(eq(indexedLogs.chainId, chainId), gt(indexedLogs.blockNumber, ancestor)));
  return rows.length;
}
