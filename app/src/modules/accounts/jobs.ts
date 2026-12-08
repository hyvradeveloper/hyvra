import { and, eq, isNotNull, isNull, lt } from 'drizzle-orm';
import type { Hex } from 'viem';
import { db } from '../../db/client';
import { sponsorSpend } from '../../db/schema';
import { logger } from '../../lib/logger';
import type { WorkerCtx } from '../../lib/queue';
import { currentBundler } from './service';
import { releaseSponsor, settleByPrep } from './sponsor';

/**
 * A reservation with no hash never reached the client (prepare binds the hash before returning a sponsored op, and
 * a failed bind returns the unsponsored op), so it is released after this.
 */
export const UNSENT_RELEASE_MS = 10 * 60_000;
/** Slack after the paymaster signature's validUntil for block timestamps and receipt indexing lag. */
export const EXPIRY_GRACE_MS = 5 * 60_000;

/**
 * Settles sponsored ops from the on-chain receipt of their bound hash, whoever submitted them (ind1-M1). A bound
 * reservation is released only after the paymaster signature's validUntil (+ grace) has passed with no receipt; with
 * no known validUntil it is held (it keeps counting against the caps) until a receipt settles it.
 */
export async function settleSponsorships(now = new Date()): Promise<{ settled: number; released: number }> {
  let settled = 0;
  let released = 0;
  const stale = await db
    .select({ prepId: sponsorSpend.prepId })
    .from(sponsorSpend)
    .where(
      and(
        eq(sponsorSpend.status, 'reserved'),
        isNull(sponsorSpend.userOpHash),
        lt(sponsorSpend.createdAt, new Date(now.getTime() - UNSENT_RELEASE_MS)),
      ),
    )
    .limit(500);
  for (const r of stale) if (await releaseSponsor(r.prepId)) released++;

  const bound = await db
    .select({
      prepId: sponsorSpend.prepId,
      hash: sponsorSpend.userOpHash,
      validUntil: sponsorSpend.validUntil,
    })
    .from(sponsorSpend)
    .where(and(eq(sponsorSpend.status, 'reserved'), isNotNull(sponsorSpend.userOpHash)))
    .limit(500);
  const bundler = currentBundler();
  for (const r of bound) {
    try {
      const receipt = await bundler.receipt(r.hash as Hex);
      if (receipt) {
        // a reverted op still paid gas: settle it either way
        if (await settleByPrep(r.prepId, receipt.actualGasCost)) settled++;
      } else if (r.validUntil && now.getTime() > r.validUntil.getTime() + EXPIRY_GRACE_MS) {
        if (await releaseSponsor(r.prepId)) released++;
      }
    } catch (err) {
      logger.warn({ prepId: r.prepId, err: (err as Error).message }, 'sponsor settle check failed');
    }
  }
  return { settled, released };
}

export default function registerAccountJobs(ctx: WorkerCtx): Promise<void> {
  ctx.process('maintenance', 'accounts.sponsor-settle', async () => settleSponsorships());
  return ctx.schedule('maintenance', 'accounts.sponsor-settle', 30_000);
}
