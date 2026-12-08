import type { Address } from 'viem';
import { parseAbi } from 'viem';

/**
 * Guard pools on Elysium 99901, each checked live on 2026-12-07 (docs chain-facts rows F24 to F26): token0/token1,
 * liquidity and `observe([300,0])` answer. Only these pools feed the price guard; nothing else is trusted.
 * USDC/WHYPE: the two deepest concentrated-liquidity pools that expose `observe` (Kyber also routes through a
 * prop-AMM 0xcd82...a259 that exposes no token0/slot0/observe, so it cannot be a guard source).
 * kHYPE/WHYPE: the only kHYPE pool Kyber routes through (the second agreeing source for kHYPE is the Kyber quote).
 */
export const USDC: Address = '0xb47c4C8F73F009CC0C0d3f92B388d13E293F0B65';
export const WHYPE: Address = '0xbA876237B0F021A6c6D852d6c26E107997cC5E81';
export const KHYPE: Address = '0x248888d396a546a69a188f3deb476964e581e9d0';
/** Kyber's native-token marker (route tokenOut for native HYPE). */
export const KYBER_NATIVE: Address = '0xEeeeeEeeeEeEeeEeEeEeeEEEeeeeEeeeeeeeEEeE';

export type GuardPool = {
  address: Address;
  name: string;
  token0: Address;
  token1: Address;
  /** Pool exposes Uniswap-v3 `observe(uint32[])`; false = sampled spot TWAP (R6). */
  observe: boolean;
};

export const HYPE_POOLS: readonly GuardPool[] = [
  {
    address: '0x97796D80b6A1db78632f7451196b04f307329EB6',
    name: 'aero-cl USDC/WHYPE ts100',
    token0: USDC,
    token1: WHYPE,
    observe: true,
  },
  {
    address: '0xd329b88ba62483918c3f6c9421178345cf9eebc2',
    name: 'ramses-v3 USDC/WHYPE ts50',
    token0: USDC,
    token1: WHYPE,
    observe: true,
  },
];

export const KHYPE_POOL: GuardPool = {
  address: '0x180aa783d1cffc984cecb27b710686146a8905db',
  name: 'aero-cl kHYPE/WHYPE ts1',
  token0: KHYPE,
  token1: WHYPE,
  observe: true,
};

/**
 * BACKLOG 62: local fork chain ids and the live chain whose pool config each one forks: 31337 is the Elysium fork
 * (anvil forks Elysium state, so the Elysium pools above exist at the same addresses), 31338 the HyperEVM fork (no
 * guard pools: they are Elysium pools).
 */
export const FORK_POOL_CHAIN: Readonly<Record<number, number>> = { 31337: 99901, 31338: 999 };

/** The chain whose pool config applies: a fork id maps to its live chain outside production, never in production. */
export function poolConfigChain(chainId: number, production: boolean): number | null {
  const live = FORK_POOL_CHAIN[chainId];
  if (live === undefined) return chainId;
  return production ? null : live;
}

/** Pools exist only on Elysium mainnet (and, outside production, its fork); every other chain has none (no_pool). */
export const poolsChain = (chainId: number, production = false) =>
  poolConfigChain(chainId, production) === 99901;

export const poolAbi = parseAbi([
  'function observe(uint32[] secondsAgos) view returns (int56[] tickCumulatives, uint160[] secondsPerLiquidityCumulativeX128s)',
  'function slot0() view returns (uint160 sqrtPriceX96, int24 tick, uint16 observationIndex, uint16 observationCardinality, uint16 observationCardinalityNext, bool unlocked)',
]);

// ------------------------------------------------------------------ tick math (Uniswap v3 TickMath, bigint)

export const MIN_TICK = -887272;
export const MAX_TICK = 887272;
const Q32 = 1n << 32n;
export const Q192 = 1n << 192n;

const MULS: Array<[number, bigint]> = [
  [0x2, 0xfff97272373d413259a46990580e213an],
  [0x4, 0xfff2e50f5f656932ef12357cf3c7fdccn],
  [0x8, 0xffe5caca7e10e4e61c3624eaa0941cd0n],
  [0x10, 0xffcb9843d60f6159c9db58835c926644n],
  [0x20, 0xff973b41fa98c081472e6896dfb254c0n],
  [0x40, 0xff2ea16466c96a3843ec78b326b52861n],
  [0x80, 0xfe5dee046a99a2a811c461f1969c3053n],
  [0x100, 0xfcbe86c7900a88aedcffc83b479aa3a4n],
  [0x200, 0xf987a7253ac413176f2b074cf7815e54n],
  [0x400, 0xf3392b0822b70005940c7a398e4b70f3n],
  [0x800, 0xe7159475a2c29b7443b29c7fa6e889d9n],
  [0x1000, 0xd097f3bdfd2022b8845ad8f792aa5825n],
  [0x2000, 0xa9f746462d870fdf8a65dc1f90e061e5n],
  [0x4000, 0x70d869a156d2a1b890bb3df62baf32f7n],
  [0x8000, 0x31be135f97d08fd981231505542fcfa6n],
  [0x10000, 0x9aa508b5b7a84e1c677de54f3e99bc9n],
  [0x20000, 0x5d6af8dedb81196699c329225ee604n],
  [0x40000, 0x2216e584f5fa1ea926041bedfe98n],
  [0x80000, 0x48a170391f7dc42444e8fa2n],
];

/** sqrt(1.0001^tick) * 2^96, exactly as TickMath.getSqrtRatioAtTick. */
export function sqrtRatioAtTick(tick: number): bigint {
  if (!Number.isInteger(tick) || tick < MIN_TICK || tick > MAX_TICK) throw new Error('tick out of range');
  const abs = Math.abs(tick);
  let ratio = abs & 0x1 ? 0xfffcb933bd6fad37aa2d162d1a594001n : 0x100000000000000000000000000000000n;
  for (const [bit, mul] of MULS) if (abs & bit) ratio = (ratio * mul) >> 128n;
  if (tick > 0) ratio = ((1n << 256n) - 1n) / ratio;
  return (ratio >> 32n) + (ratio % Q32 === 0n ? 0n : 1n);
}

/** Mean tick over `windowSec` from two tick cumulatives (rounded toward negative infinity, as OracleLibrary). */
export function meanTick(cumOld: bigint, cumNew: bigint, windowSec: number): number {
  const w = BigInt(windowSec);
  const d = cumNew - cumOld;
  let t = d / w;
  if (d < 0n && d % w !== 0n) t -= 1n;
  return Number(t);
}

/**
 * Price of one whole token (1e18 base units) of `asset` in USD micros, from a token1-per-token0 sqrt price.
 * USDC/WHYPE pool (token0 USDC): micros per 1e18 wei = 1e18 * 2^192 / sqrtP^2.
 */
export function usdcPerWholeFromSqrt(sqrtX96: bigint, usdcIsToken0: boolean): bigint {
  const sq = sqrtX96 * sqrtX96;
  if (sq === 0n) throw new Error('zero price');
  return usdcIsToken0 ? (10n ** 18n * Q192) / sq : (10n ** 18n * sq) / Q192;
}

/** kHYPE price in USD micros per whole kHYPE: HYPE price times WHYPE-per-kHYPE (token0 kHYPE). */
export function khypeFromSqrt(sqrtX96: bigint, hypeMicrosPerWhole: bigint): bigint {
  return (hypeMicrosPerWhole * sqrtX96 * sqrtX96) / Q192;
}
