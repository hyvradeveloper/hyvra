import { logger } from '../../lib/logger';
import { getRedis } from '../../lib/redis';
import { type Escrow, escrow, FILLED, OPEN, REFUNDED } from './escrow';

const LOW = 'reload:refund:low';
export const refunderDeps = { escrow: (): Escrow | null => escrow(), window: 200 };

/**
 * KEEP-5 refund keeper: calls ReloadEscrow.refund(id) for every open order past its deadline. Reads the escrow
 * directly (never the index), from the lowest id that may still be open, so it works with the filler and the indexer
 * both down (R7). Order deadlines rise with ids (fixed timeout), so the window from the low mark covers every due order.
 */
export async function refundPass(now: Date = new Date()): Promise<{ refunded: number }> {
  const e = refunderDeps.escrow();
  if (!e) return { refunded: 0 };
  const redis = getRedis();
  const low = BigInt((await redis.get(LOW)) ?? '1');
  const next = await e.nextId();
  const ids: bigint[] = [];
  for (let id = low; id < next && ids.length < refunderDeps.window; id++) ids.push(id);
  if (ids.length === 0) return { refunded: 0 };
  const nowSec = await e.chainNow().catch(() => BigInt(Math.floor(now.getTime() / 1000)));
  const orders = await e.orders(ids);
  let refunded = 0;
  let newLow = low;
  let prefix = true;
  for (let i = 0; i < ids.length; i++) {
    const id = ids[i] as bigint;
    const o = orders[i];
    let settled = o !== undefined && (o.status === FILLED || o.status === REFUNDED);
    if (o && o.status === OPEN && o.deadline <= nowSec) {
      try {
        const r = await e.refund(id);
        if (r.status === 'success') {
          refunded++;
          settled = true;
        } else settled = (await e.order(id)).status !== OPEN;
      } catch (err) {
        logger.warn(
          { orderId: id.toString(), err: (err as Error).message },
          'reload: refund failed, retried next pass',
        );
      }
    }
    if (prefix && settled) newLow = id + 1n;
    else prefix = false;
  }
  if (newLow > low) await redis.set(LOW, newLow.toString());
  if (refunded > 0) logger.info({ refunded }, 'reload: refunded orders past deadline');
  return { refunded };
}
