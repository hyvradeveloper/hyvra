import { and, eq, gt, or, sql } from 'drizzle-orm';
import { type Address, getAbiItem, type Hex, toFunctionSelector } from 'viem';
import { config } from '../../config';
import { db } from '../../db/client';
import { indexedLogs, reloadOrders } from '../../db/schema';
import { contractAddresses } from '../../lib/contracts';
import { reloadEscrowAbi } from '../../shared/abi';
import type { Call } from './userop';

/**
 * BACKLOG 56 (20b finding 3, S-1 griefing): sybil accounts can fill ReloadEscrow's global day cap with opens and
 * re-open right after each refund. The contracts are left as audited; the sponsor (our gas) refuses a reload open for
 * an account that already has an open order, or that had an order refunded in the last
 * SPONSOR_RELOAD_REFUND_COOLDOWN_MIN minutes. A sybil paying its own gas is the accepted risk in SECURITY.md.
 */
export type ReloadGateRefusal = {
  code: 'SPONSOR_RELOAD_OPEN' | 'SPONSOR_RELOAD_COOLDOWN' | 'SPONSOR_RELOAD_OFF';
  message: string;
};

export const RELOAD_OPEN_MESSAGE =
  'You already have a reload in progress. Gas is sponsored for one open reload at a time; wait for it to finish or pay the gas in HYPE.';
export const RELOAD_COOLDOWN_MESSAGE =
  'A recent reload of yours was refunded. Gas for a new reload is sponsored again after a short wait, or pay the gas in HYPE.';

/** Issue fee step 10: with auto-reload off (launch, BACKLOG 118) a manual top-up is a direct payment, not an escrow open. */
export const RELOAD_OFF_MESSAGE =
  'Top-ups are paid directly from your account. Gas for an escrow reload is not sponsored; you pay the gas in HYPE.';

export const OPEN_SELECTOR: Hex = toFunctionSelector(getAbiItem({ abi: reloadEscrowAbi, name: 'open' }));
export const REFUND_SELECTOR: Hex = toFunctionSelector(getAbiItem({ abi: reloadEscrowAbi, name: 'refund' }));

export const reloadGateDeps = {
  escrow: (): Address | undefined => contractAddresses().escrow,
  cooldownMin: (): number => config.SPONSOR_RELOAD_REFUND_COOLDOWN_MIN,
  autoreloadEnabled: (): boolean => config.AUTORELOAD_ENABLED,
};

/** True when the batch calls ReloadEscrow.open directly (the only way an account opens an order of its own). */
export function opensReload(calls: readonly Call[]): boolean {
  const escrow = reloadGateDeps.escrow()?.toLowerCase();
  if (!escrow) return false;
  return calls.some(
    (c) => c.to.toLowerCase() === escrow && c.data.slice(0, 10).toLowerCase() === OPEN_SELECTOR,
  );
}

/**
 * Issue fee step 10: the sponsor pays for no account's reload open while auto-reload is off (the operation is still
 * built, unsponsored). A refund of an old order is not an open and stays sponsored. The keeper (on only with
 * auto-reload) keeps its own gate, reloadOpenRefusal.
 */
export function reloadOffRefusal(): ReloadGateRefusal | null {
  return reloadGateDeps.autoreloadEnabled()
    ? null
    : { code: 'SPONSOR_RELOAD_OFF', message: RELOAD_OFF_MESSAGE };
}

/**
 * null when the sponsor may pay for a reload open from this account. The refund time is when the indexer applied the
 * order's Refunded log (indexed_logs.applied_at, joined on the settle tx): reload_orders keeps exactly the spec's
 * columns. Applied time is at or after the block time, so the cooldown can only run a little long, never short.
 */
export async function reloadOpenRefusal(accountId: string, now: Date): Promise<ReloadGateRefusal | null> {
  const since = new Date(now.getTime() - reloadGateDeps.cooldownMin() * 60_000);
  const rows = await db
    .select({ status: reloadOrders.status })
    .from(reloadOrders)
    .leftJoin(
      indexedLogs,
      and(
        eq(indexedLogs.txHash, sql`'0x' || encode(${reloadOrders.settledTx}, 'hex')`),
        eq(indexedLogs.contract, 'escrow'),
        eq(indexedLogs.event, 'Refunded'),
      ),
    )
    .where(
      and(
        eq(reloadOrders.accountId, accountId),
        or(
          eq(reloadOrders.status, 'open'),
          and(eq(reloadOrders.status, 'refunded'), gt(indexedLogs.appliedAt, since)),
        ),
      ),
    );
  if (rows.some((r) => r.status === 'open'))
    return { code: 'SPONSOR_RELOAD_OPEN', message: RELOAD_OPEN_MESSAGE };
  if (rows.length > 0) return { code: 'SPONSOR_RELOAD_COOLDOWN', message: RELOAD_COOLDOWN_MESSAGE };
  return null;
}
