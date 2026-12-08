import { logger } from '../../lib/logger';
import { getRedis } from '../../lib/redis';
import { type GuardResult, priceGuard } from './guard';

/** Live HYPE price for the sponsor (audit fix L-6): written by the worker from the guarded TWAP, read by the API. */
export const HYPE_PRICE_KEY = 'runner:price:hype';

export type LivePrice = { usdMicros: bigint; at: Date };

export const encodePrice = (p: LivePrice) => `${p.usdMicros}:${p.at.getTime()}`;
export function decodePrice(raw: string | null): LivePrice | null {
  if (!raw) return null;
  const m = /^(\d+):(\d+)$/.exec(raw);
  if (!m) return null;
  const usd = BigInt(m[1] as string);
  return usd > 0n ? { usdMicros: usd, at: new Date(Number(m[2])) } : null;
}

/** The queue job result: BullMQ JSON-serialises it, so the bigint is a decimal string (BACKLOG 51.1). */
export type PriceJobResult = { usdMicros: string; at: number } | null;
export async function priceJob(now = new Date()): Promise<PriceJobResult> {
  const p = await refreshHypePrice(now);
  return p ? { usdMicros: p.usdMicros.toString(), at: p.at.getTime() } : null;
}

export const priceDeps = { guard: (): Promise<GuardResult> => priceGuard('HYPE') };

/** One refresh: only a passing guard (two pools agree, fresh) is published, stamped with the read time. */
export async function refreshHypePrice(now = new Date()): Promise<LivePrice | null> {
  const g = await priceDeps.guard();
  if (!g.ok) {
    // BACKLOG 62: say why no price was published (the sponsor stops at 10 min stale); the fork showed nothing
    logger.warn({ reason: g.reason }, 'runner:price guard failed, no live HYPE price published');
    return null;
  }
  const p = { usdMicros: g.twapUsdPerUnitE18, at: now };
  await getRedis().set(HYPE_PRICE_KEY, encodePrice(p), 'EX', 3600);
  return p;
}
