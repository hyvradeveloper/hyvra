import { config } from '../../config';
import type { Tier } from './types';

const ints = (csv: string) =>
  csv
    .split(',')
    .filter(Boolean)
    .map((p) => Number.parseInt(p, 10));

/** Reward settings parsed from config once; tests may override fields and call resetRewardSettings(). */
export const rewardSettings = {
  baseRateBps: config.REWARD_BASE_RATE_BPS,
  tierMultiplierBps: ints(config.REWARD_TIER_MULTIPLIER_BPS),
  mixSlots: ints(config.REWARD_MIX_SLOTS),
  excludedMccs: config.REWARD_EXCLUDED_MCCS.split(',').filter(Boolean),
  maxPerRunMicros: config.REWARD_MAX_PER_RUN_MICROS,
  launchEpochStart: config.LAUNCH_EPOCH_START,
  stockRoute: config.STOCK_ROUTE as 'off',
  hypercoreRoute: config.HYPERCORE_ROUTE_ENABLED,
  feedGapSec: config.REWARD_FEED_GAP_SEC,
};
const saved = structuredClone(rewardSettings);
export function resetRewardSettings(): void {
  Object.assign(rewardSettings, structuredClone(saved));
}

export const asTier = (n: number): Tier => (n >= 3 ? 3 : n <= 0 ? 0 : (Math.trunc(n) as Tier));

/** Tier multiplier in bps (tier 0 = 10000 = 1.0x). */
export function tierMultiplierBps(tier: Tier): number {
  const v = rewardSettings.tierMultiplierBps[tier];
  if (v === undefined) throw new Error(`no multiplier for tier ${tier}`);
  return v;
}

/** How many mix entries a tier may hold. */
export function mixSlots(tier: Tier): number {
  const v = rewardSettings.mixSlots[tier];
  if (v === undefined) throw new Error(`no mix slots for tier ${tier}`);
  return v;
}

/** owed = floor(spend * BASE_RATE_BPS * tierMultiplierBps / 1e8). Spend below zero owes nothing. */
export function owedFor(spendMicros: bigint, tier: Tier): bigint {
  if (spendMicros <= 0n) return 0n;
  return (spendMicros * BigInt(rewardSettings.baseRateBps) * BigInt(tierMultiplierBps(tier))) / 100_000_000n;
}
