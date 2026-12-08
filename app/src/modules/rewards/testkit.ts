import type { Address } from 'viem';
import type { AccountValue, Mix, MixAsset, Tier } from './types';

/** Test helpers for the reward engine (not imported by app code). */
export function rng(seed: number) {
  let a = seed >>> 0;
  const next = () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  return { next, int: (lo: number, hi: number) => lo + Math.floor(next() * (hi - lo + 1)) };
}

export const addrOf = (i: number): Address => `0x${(i + 1).toString(16).padStart(40, '0')}` as Address;
export const idOf = (i: number) => `00000000-0000-4000-8000-${(i + 1).toString(16).padStart(12, '0')}`;

export function acct(i: number, owed: bigint, extra: Partial<AccountValue> = {}): AccountValue {
  return {
    accountId: idOf(i),
    address: addrOf(i),
    spendMicros: 0n,
    tier: 0 as Tier,
    owedMicros: owed,
    ...extra,
  };
}

/** A random valid mix of up to `slots` entries. */
export function randomMix(r: ReturnType<typeof rng>, slots: number, assets: readonly MixAsset[]): Mix {
  const n = r.int(1, Math.min(slots, assets.length));
  const pool = [...assets];
  const picked: MixAsset[] = [];
  for (let i = 0; i < n; i++) picked.push(pool.splice(r.int(0, pool.length - 1), 1)[0] as MixAsset);
  const mix: Mix = {};
  let left = 100;
  picked.forEach((a, i) => {
    const p = i === picked.length - 1 ? left : r.int(1, left - (picked.length - 1 - i));
    mix[a] = p;
    left -= p;
  });
  return mix;
}
