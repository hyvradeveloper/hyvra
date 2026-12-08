import { and, eq, isNull, lt } from 'drizzle-orm';
import type { Hex } from 'viem';
import { db } from '../../db/client';
import { sponsorSpend } from '../../db/schema';
import { logger } from '../../lib/logger';
import type { WorkerCtx } from '../../lib/queue';
import { currentBundler } from './service';
import { releaseSponsor, settleByPrep } from './sponsor';

/** A prepared op lives 120 s; a reservation never linked to a sent op is released after this. */
export const UNSENT_RELEASE_MS = 10 * 60_000;
/** A sent op with no receipt after this is treated as never mined and its reservation is released. */
export const UNMINED_RELEASE_MS = 60 * 60_000;

/** Settles sponsored ops from their receipts and releases reservations that never reached the chain. */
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

  const sent = await db
    .select({ prepId: sponsorSpend.prepId, hash: sponsorSpend.userOpHash, createdAt: sponsorSpend.createdAt })
    .from(sponsorSpend)
    .where(eq(sponsorSpend.status, 'reserved'))
    .limit(500);
  const bundler = currentBundler();
  for (const r of sent) {
    if (!r.hash) continue;
    try {
      const receipt = await bundler.receipt(r.hash as Hex);
      if (receipt) {
        // a reverted op still paid gas: settle it either way
        if (await settleByPrep(r.prepId, receipt.actualGasCost)) settled++;
      } else if (now.getTime() - r.createdAt.getTime() > UNMINED_RELEASE_MS) {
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
