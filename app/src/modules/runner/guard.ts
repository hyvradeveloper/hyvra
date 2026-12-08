import type { Address } from 'viem';
import { config } from '../../config';
import { getRedis } from '../../lib/redis';
import { publicClient } from '../../lib/viem';
import { kyberRoute } from './kyber';
import {
  type GuardPool,
  HYPE_POOLS,
  KHYPE,
  KHYPE_POOL,
  KYBER_NATIVE,
  khypeFromSqrt,
  meanTick,
  poolAbi,
  poolsChain,
  sqrtRatioAtTick,
  USDC,
  usdcPerWholeFromSqrt,
} from './pools';

export type GuardAsset = 'HYPE' | 'kHYPE';
export type GuardResult =
  | { ok: true; twapUsdPerUnitE18: bigint; poolsAgreeBps: number }
  | { ok: false; reason: 'pools_disagree' | 'stale' | 'no_pool' | 'depth' };

/** R1: two sources over the same window must agree within this. */
export const AGREE_BPS = 100;
/** R5: the 2x-size quote may sit at most this far below the TWAP (Overview burn rule uses 2%; a reported default). */
export const MAX_IMPACT_BPS = 200;
export const SLIPPAGE_BPS = 50;
/** R6: sampled spot TWAP (pools without `observe`): one sample every 10 s, at least 6 in the window. */
export const SAMPLE_EVERY_SEC = 10;
export const MIN_SAMPLES = 6;
export const samplesKey = (pool: Address) => `runner:samples:${pool.toLowerCase()}`;

class Stale extends Error {}

/** Chain and quote reads, swappable in tests. */
export const guardDeps = {
  chainId: () => config.CHAIN_ID,
  /** BACKLOG 62: a fork chain id uses its live chain's pools only outside production. */
  production: () => config.NODE_ENV === 'production',
  nowSec: () => Math.floor(Date.now() / 1000),
  async headTimestamp(): Promise<number> {
    const b = await publicClient.getBlock({ blockTag: 'latest' });
    return Number(b.timestamp);
  },
  async observe(pool: Address, windowSec: number): Promise<[bigint, bigint]> {
    const [cum] = await publicClient.readContract({
      address: pool,
      abi: poolAbi,
      functionName: 'observe',
      args: [[windowSec, 0]],
    });
    return [cum[0] as bigint, cum[1] as bigint];
  },
  async sqrtPrice(pool: Address): Promise<bigint> {
    const s = await publicClient.readContract({ address: pool, abi: poolAbi, functionName: 'slot0' });
    return s[0];
  },
  async samples(pool: Address): Promise<Array<{ at: number; priceE18: bigint }>> {
    const raw = await getRedis().lrange(samplesKey(pool), 0, 200);
    return raw.map((r) => {
      const [at, p] = r.split(':');
      return { at: Number(at), priceE18: BigInt(p ?? '0') };
    });
  },
  /** Kyber amountOut for a USDC amount (throws when the API is down). */
  async quoteOut(tokenOut: Address, usdcMicros: bigint): Promise<bigint> {
    return BigInt((await kyberRoute(USDC, tokenOut, usdcMicros)).amountOut);
  },
};

/**
 * R2: units of the asset for `usdMicros` at the TWAP, less slippage, rounded down once:
 * floor(usd * 1e18 * (10000 - bps) / (twap * 10000)). twap = USD micros per whole (1e18-unit) asset.
 */
export function minOutFor(usdMicros: bigint, twapUsdPerUnitE18: bigint, slippageBps = SLIPPAGE_BPS): bigint {
  if (usdMicros < 0n) throw new Error('usd below zero');
  if (twapUsdPerUnitE18 <= 0n) throw new Error('twap must be positive');
  if (!Number.isInteger(slippageBps) || slippageBps < 0 || slippageBps >= 10_000)
    throw new Error('bad slippage');
  return (usdMicros * 10n ** 18n * BigInt(10_000 - slippageBps)) / (twapUsdPerUnitE18 * 10_000n);
}

/** R6: time-weighted mean of spot samples in [now - window, now]; each sample counts until the next (last until now). */
export function sampledTwap(
  samples: Array<{ at: number; priceE18: bigint }>,
  windowSec: number,
  nowSec: number,
): bigint | null {
  const from = nowSec - windowSec;
  const s = samples.filter((x) => x.at >= from && x.at <= nowSec).sort((a, b) => a.at - b.at);
  if (s.length < MIN_SAMPLES) return null;
  let acc = 0n;
  let total = 0n;
  for (let i = 0; i < s.length; i++) {
    const cur = s[i] as { at: number; priceE18: bigint };
    const end = i + 1 < s.length ? (s[i + 1] as { at: number }).at : nowSec;
    const dt = BigInt(Math.max(1, end - cur.at));
    acc += cur.priceE18 * dt;
    total += dt;
  }
  return acc / total;
}

export const agreeBps = (a: bigint, b: bigint): number => {
  const lo = a < b ? a : b;
  const d = a > b ? a - b : b - a;
  return lo <= 0n ? 10_000 : Number((d * 10_000n) / lo);
};

/** The pool's TWAP sqrt price (observe) or, for pools without `observe`, null with the sampled path used instead. */
async function poolTwapSqrt(p: GuardPool, windowSec: number): Promise<bigint> {
  let cum: [bigint, bigint];
  try {
    cum = await guardDeps.observe(p.address, windowSec);
  } catch {
    // `OLD`: the pool has no observation that far back; or the read failed. Either way no price.
    throw new Stale();
  }
  return sqrtRatioAtTick(meanTick(cum[0], cum[1], windowSec));
}

async function usdPerHype(p: GuardPool, windowSec: number): Promise<bigint> {
  const usdc0 = p.token0.toLowerCase() === USDC.toLowerCase();
  if (p.observe) return usdcPerWholeFromSqrt(await poolTwapSqrt(p, windowSec), usdc0);
  const t = sampledTwap(await guardDeps.samples(p.address), windowSec, guardDeps.nowSec());
  if (t === null) throw new Stale();
  return t;
}

/** R5: quote 2x the size; if the units come back more than MAX_IMPACT_BPS under the TWAP the market is too thin. */
async function depthOk(tokenOut: Address, usdMicros: bigint, twap: bigint): Promise<boolean> {
  const size = usdMicros * 2n;
  let out: bigint;
  try {
    out = await guardDeps.quoteOut(tokenOut, size);
  } catch {
    return false; // Kyber down: same as a guard fail
  }
  const fair = (size * 10n ** 18n) / twap;
  if (fair === 0n) return false;
  return out * 10_000n >= fair * BigInt(10_000 - MAX_IMPACT_BPS);
}

/**
 * R1, R5, R6: fail closed. HYPE: the two USDC/WHYPE pools' TWAPs over the same window must agree within 1%.
 * kHYPE: HYPE guard first, then the kHYPE/WHYPE pool TWAP times the HYPE TWAP must agree within 1% with the Kyber
 * quote's price (only one kHYPE pool exists). With `usdMicros` the depth floor runs on that size.
 */
export async function priceGuard(
  asset: GuardAsset,
  windowSec = 180,
  usdMicros?: bigint,
): Promise<GuardResult> {
  if (!Number.isInteger(windowSec) || windowSec < 60 || windowSec > 300)
    throw new Error('window must be 60..300 s');
  if (!poolsChain(guardDeps.chainId(), guardDeps.production())) return { ok: false, reason: 'no_pool' };
  try {
    const head = await guardDeps.headTimestamp();
    if (guardDeps.nowSec() - head > windowSec) return { ok: false, reason: 'stale' };
    if (HYPE_POOLS.length < 2) return { ok: false, reason: 'no_pool' };
    const [a, b] = await Promise.all(HYPE_POOLS.slice(0, 2).map((p) => usdPerHype(p, windowSec)));
    const hype = a as bigint;
    let agree = agreeBps(hype, b as bigint);
    if (agree > AGREE_BPS) return { ok: false, reason: 'pools_disagree' };
    let twap = hype;
    let tokenOut: Address = KYBER_NATIVE;
    if (asset === 'kHYPE') {
      twap = khypeFromSqrt(await poolTwapSqrt(KHYPE_POOL, windowSec), hype);
      tokenOut = KHYPE;
      const probe = usdMicros && usdMicros > 0n ? usdMicros : 100_000_000n;
      let out: bigint;
      try {
        out = await guardDeps.quoteOut(KHYPE, probe);
      } catch {
        return { ok: false, reason: 'depth' };
      }
      if (out <= 0n) return { ok: false, reason: 'depth' };
      const quotePrice = (probe * 10n ** 18n) / out;
      const k = agreeBps(twap, quotePrice);
      if (k > AGREE_BPS) return { ok: false, reason: 'pools_disagree' };
      agree = Math.max(agree, k);
    }
    if (usdMicros !== undefined && usdMicros > 0n && !(await depthOk(tokenOut, usdMicros, twap)))
      return { ok: false, reason: 'depth' };
    return { ok: true, twapUsdPerUnitE18: twap, poolsAgreeBps: agree };
  } catch (err) {
    if (err instanceof Stale) return { ok: false, reason: 'stale' };
    return { ok: false, reason: 'stale' };
  }
}

/** R6 sampler: one spot read per pool without `observe` (none of the verified pools today), kept 10 min in Redis. */
export async function samplePools(pools: readonly GuardPool[] = HYPE_POOLS): Promise<number> {
  let n = 0;
  for (const p of pools) {
    if (p.observe) continue;
    const price = usdcPerWholeFromSqrt(
      await guardDeps.sqrtPrice(p.address),
      p.token0.toLowerCase() === USDC.toLowerCase(),
    );
    const r = getRedis();
    await r.lpush(samplesKey(p.address), `${guardDeps.nowSec()}:${price}`);
    await r.ltrim(samplesKey(p.address), 0, 60);
    n++;
  }
  return n;
}
