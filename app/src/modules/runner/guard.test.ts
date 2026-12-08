import { afterEach, describe, expect, test } from 'bun:test';
import fc from 'fast-check';
import { guardDeps, MIN_SAMPLES, minOutFor, priceGuard, sampledTwap } from './guard';
import {
  FORK_POOL_CHAIN,
  HYPE_POOLS,
  KHYPE,
  KHYPE_POOL,
  khypeFromSqrt,
  meanTick,
  poolConfigChain,
  poolsChain,
  sqrtRatioAtTick,
  usdcPerWholeFromSqrt,
} from './pools';

const saved = { ...guardDeps };
afterEach(() => Object.assign(guardDeps, saved));
const NOW = 1_800_000_000;
const HYPE_TICK = 235_712; // about $58 per HYPE for a USDC(token0)/WHYPE(token1) pool
const K_TICK = 279; // about 1.028 WHYPE per kHYPE
const priceAt = (tick: number) => usdcPerWholeFromSqrt(sqrtRatioAtTick(tick), true);

function mock(
  o: {
    ticks?: [number, number];
    head?: number;
    chain?: number;
    quoteRatioBps?: number;
    observeFails?: boolean;
    production?: boolean;
  } = {},
) {
  const [t1, t2] = o.ticks ?? [HYPE_TICK, HYPE_TICK + 20];
  Object.assign(guardDeps, {
    chainId: () => o.chain ?? 99901,
    production: () => o.production ?? false,
    nowSec: () => NOW,
    headTimestamp: async () => o.head ?? NOW - 1,
    observe: async (pool: string, w: number): Promise<[bigint, bigint]> => {
      if (o.observeFails) throw new Error('OLD');
      const tick = pool === HYPE_POOLS[0]?.address ? t1 : pool === HYPE_POOLS[1]?.address ? t2 : K_TICK;
      return [1_000_000n, 1_000_000n + BigInt(tick) * BigInt(w)];
    },
    quoteOut: async (tokenOut: string, usd: bigint) => {
      const hype = priceAt(t1);
      const p = tokenOut === KHYPE ? khypeFromSqrt(sqrtRatioAtTick(K_TICK), hype) : hype;
      return (((usd * 10n ** 18n) / p) * BigInt(o.quoteRatioBps ?? 9990)) / 10_000n;
    },
  });
}

describe('price guard', () => {
  test('agreeing pools pass, TWAP is about $58', async () => {
    mock();
    const g = await priceGuard('HYPE', 180, 1_000_000_000n);
    expect(g.ok).toBe(true);
    if (g.ok) {
      expect(g.twapUsdPerUnitE18 > 57_000_000n && g.twapUsdPerUnitE18 < 59_000_000n).toBe(true);
      expect(g.poolsAgreeBps).toBeLessThanOrEqual(100);
    }
    const k = await priceGuard('kHYPE', 180, 1_000_000_000n);
    expect(k.ok).toBe(true);
  });
  test('disagree blocks', async () => {
    mock({ ticks: [HYPE_TICK, HYPE_TICK + 150] }); // about 1.5%
    expect(await priceGuard('HYPE')).toEqual({ ok: false, reason: 'pools_disagree' });
    expect(await priceGuard('kHYPE')).toEqual({ ok: false, reason: 'pools_disagree' });
  });
  test('stale blocks', async () => {
    mock({ head: NOW - 181 });
    expect(await priceGuard('HYPE', 180)).toEqual({ ok: false, reason: 'stale' });
    mock({ observeFails: true });
    expect(await priceGuard('HYPE', 180)).toEqual({ ok: false, reason: 'stale' });
  });
  test('no pool blocks', async () => {
    mock({ chain: 99801 });
    expect(await priceGuard('HYPE')).toEqual({ ok: false, reason: 'no_pool' });
    expect(await priceGuard('kHYPE')).toEqual({ ok: false, reason: 'no_pool' });
  });
  test('BACKLOG 62: fork chain ids use their live chain pool config, only outside production', async () => {
    expect(FORK_POOL_CHAIN).toEqual({ 31337: 99901, 31338: 999 });
    expect(poolConfigChain(31337, false)).toBe(99901);
    expect(poolConfigChain(31338, false)).toBe(999);
    expect(poolConfigChain(31337, true)).toBeNull();
    expect(poolConfigChain(99901, true)).toBe(99901);
    expect(poolsChain(99901, true)).toBe(true);
    expect(poolsChain(999, false)).toBe(false);
    // the Elysium fork prices from the forked Elysium pools: the worker's guard passes there
    mock({ chain: 31337 });
    expect((await priceGuard('HYPE')).ok).toBe(true);
    expect((await priceGuard('kHYPE', 180, 1_000_000_000n)).ok).toBe(true);
    // the HyperEVM fork has no guard pools; a fork id in production has none either
    mock({ chain: 31338 });
    expect(await priceGuard('HYPE')).toEqual({ ok: false, reason: 'no_pool' });
    mock({ chain: 31337, production: true });
    expect(await priceGuard('HYPE')).toEqual({ ok: false, reason: 'no_pool' });
  });
  test('thin depth blocks', async () => {
    mock({ quoteRatioBps: 9700 }); // 3% under the TWAP at 2x size
    expect(await priceGuard('HYPE', 180, 1_000_000_000n)).toEqual({ ok: false, reason: 'depth' });
    mock({ quoteRatioBps: 9850 });
    expect((await priceGuard('HYPE', 180, 1_000_000_000n)).ok).toBe(true);
  });
  test('window must be 60..300 s', async () => {
    mock();
    await expect(priceGuard('HYPE', 59)).rejects.toThrow();
    await expect(priceGuard('HYPE', 301)).rejects.toThrow();
  });
  test('minOut fuzz', () => {
    fc.assert(
      fc.property(fc.bigInt(0n, 2_000_000_000n), fc.bigInt(10n ** 15n, 10n ** 24n), (usd, twap) => {
        const m = minOutFor(usd, twap);
        const lhs = usd * 10n ** 18n * 9950n;
        // exactly floor(usd * 1e18 * 9950 / (twap * 10000))
        expect(m * twap * 10_000n <= lhs).toBe(true);
        expect((m + 1n) * twap * 10_000n > lhs).toBe(true);
        expect(m).toBe((usd * 10n ** 18n * 9950n) / (twap * 10_000n));
      }),
      { numRuns: 2000 },
    );
  });
  test('sampled twap needs 6 samples', () => {
    const s = (n: number) =>
      Array.from({ length: n }, (_, i) => ({ at: NOW - 170 + i * 10, priceE18: 58_000_000n + BigInt(i) }));
    expect(sampledTwap(s(MIN_SAMPLES - 1), 180, NOW)).toBeNull();
    const t = sampledTwap(s(MIN_SAMPLES), 180, NOW);
    expect(t !== null && t >= 58_000_000n && t <= 58_000_005n).toBe(true);
    // samples older than the window do not count
    expect(
      sampledTwap(
        s(10).map((x) => ({ ...x, at: x.at - 400 })),
        180,
        NOW,
      ),
    ).toBeNull();
  });
});

describe('tick math', () => {
  test('matches Uniswap TickMath at known points', () => {
    expect(sqrtRatioAtTick(0)).toBe(1n << 96n);
    expect(sqrtRatioAtTick(-887272)).toBe(4295128739n);
    expect(sqrtRatioAtTick(887272)).toBe(1461446703485210103287273052203988822378723970342n);
  });
  test('mean tick rounds toward negative infinity', () => {
    expect(meanTick(0n, -181n, 180)).toBe(-2);
    expect(meanTick(0n, 181n, 180)).toBe(1);
  });
  test('kHYPE pool is token0 kHYPE', () => {
    expect(KHYPE_POOL.token0.toLowerCase()).toBe(KHYPE.toLowerCase());
  });
});
