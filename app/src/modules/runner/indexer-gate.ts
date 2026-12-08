import { config } from '../../config';
import { db } from '../../db/client';
import type { Tx } from '../../db/types';
import { readCursor } from '../indexer/cursor';

export const INDEXER_BEHIND = 'indexer_behind';

/** `safe` is the highest indexed block at least INDEXER_CONFIRMATIONS deep; `safeAt` its block time. */
export type IndexerGate = { ok: boolean; last: number; safe: number; safeAt: string | null };

/**
 * BACKLOG 37 (ind2-L1 follow-on): a run may compute only once the indexer has applied, past the confirmation depth,
 * a block stamped at or after the window end (the engine counts events with `at < end`). Block timestamps never go
 * down, so every block of the window is then indexed and final: an unstake in the window's last block is counted.
 * Reads the indexer's own cursor (indexer:cursor in kv); `blockTime` is one RPC read of the safe block.
 */
export async function indexerGate(
  end: Date,
  blockTime: (n: number) => Promise<Date>,
  q: Tx = db,
): Promise<IndexerGate> {
  const cur = await readCursor(q, config.DEPLOY_BLOCK);
  const safe = cur.last - config.INDEXER_CONFIRMATIONS;
  if (safe < config.DEPLOY_BLOCK) return { ok: false, last: cur.last, safe, safeAt: null };
  const at = await blockTime(safe);
  return { ok: at.getTime() >= end.getTime(), last: cur.last, safe, safeAt: at.toISOString() };
}
