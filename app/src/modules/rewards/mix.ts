import { and, desc, eq, inArray, lte } from 'drizzle-orm';
import { db } from '../../db/client';
import { auditLog, rewardPrefs } from '../../db/schema';
import type { Tx } from '../../db/types';
import { AppError } from '../../lib/errors';
import { mixSlots, rewardSettings } from './tiers';
import { MIX_ASSETS, type Mix, type MixAsset, ROUTE_OF, type RouteMap, type Tier, zeroRoutes } from './types';

/** R8: an account that never chose gets 100% USDC on Elysium. */
export const DEFAULT_MIX: Readonly<Mix> = Object.freeze({ USDC: 100 });

/** audit_log action that keeps every mix change (the snapshot history; reward_prefs keeps only the latest). */
export const MIX_ACTION = 'rewards.setMix';

/** Tie order for the split remainder: USDC first (R7). */
const TIE_ORDER: readonly MixAsset[] = ['USDC', 'USDC_HL', 'HYPE', 'kHYPE'];

/**
 * R6: integer percents 1..100 summing to 100, at most mixSlots(tier) entries, only offered assets. A stock token
 * (or any unknown key) is refused while STOCK_ROUTE=off; USDC_HL is refused while the HyperCore route is off.
 */
export function validateMix(input: Record<string, unknown>, tier: Tier): Mix {
  const out: Mix = {};
  let sum = 0;
  const keys = Object.keys(input);
  for (const k of keys) {
    if (!(MIX_ASSETS as readonly string[]).includes(k))
      throw new AppError('VALIDATION', `asset ${k} is not offered`, 400, { reason: 'not_offered' });
    if (k === 'USDC_HL' && !rewardSettings.hypercoreRoute)
      throw new AppError('VALIDATION', 'USDC to Hyperliquid is not offered yet', 400, {
        reason: 'not_offered',
      });
    const v = input[k];
    if (typeof v !== 'number' || !Number.isInteger(v) || v < 1 || v > 100)
      throw new AppError('VALIDATION', `percent for ${k} must be a whole number from 1 to 100`);
    out[k as MixAsset] = v;
    sum += v;
  }
  if (keys.length === 0) throw new AppError('VALIDATION', 'mix is empty');
  if (sum !== 100) throw new AppError('VALIDATION', 'mix percents must add up to 100');
  if (keys.length > mixSlots(tier))
    throw new AppError('VALIDATION', `tier ${tier} allows at most ${mixSlots(tier)} assets in the mix`);
  return out;
}

/** Parses a stored mix; anything malformed falls back to the default (never throws inside a run). */
export function parseStoredMix(v: unknown): Mix {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return { ...DEFAULT_MIX };
  const out: Mix = {};
  let sum = 0;
  for (const [k, p] of Object.entries(v as Record<string, unknown>)) {
    if (!(MIX_ASSETS as readonly string[]).includes(k)) return { ...DEFAULT_MIX };
    if (typeof p !== 'number' || !Number.isInteger(p) || p < 1 || p > 100) return { ...DEFAULT_MIX };
    out[k as MixAsset] = p;
    sum += p;
  }
  return sum === 100 ? out : { ...DEFAULT_MIX };
}

/**
 * R7: each route gets floor(paid * pct / 100); the remainder goes to the largest-percent route (ties: USDC first),
 * so the routes sum to `paid` exactly. USDC_HL without a verified link (or with a change pending) is added to USDC.
 * `stockOk` is the literal false: no stock route exists in v1.
 */
export function splitByMix(paid: bigint, mix: Mix, linked: boolean, _stockOk: false): RouteMap {
  const pct = new Map<MixAsset, number>();
  for (const a of MIX_ASSETS) {
    const p = mix[a] ?? 0;
    if (p <= 0) continue;
    const key: MixAsset = a === 'USDC_HL' && !linked ? 'USDC' : a;
    pct.set(key, (pct.get(key) ?? 0) + p);
  }
  let total = 0;
  for (const p of pct.values()) total += p;
  if (total !== 100) throw new Error('splitByMix: mix must sum to 100');
  const out = zeroRoutes();
  let given = 0n;
  let top: MixAsset | undefined;
  for (const a of TIE_ORDER) {
    const p = pct.get(a);
    if (!p) continue;
    const share = (paid * BigInt(p)) / 100n;
    out[ROUTE_OF[a]] += share;
    given += share;
    if (top === undefined || p > (pct.get(top) ?? 0)) top = a;
  }
  if (top !== undefined) out[ROUTE_OF[top]] += paid - given;
  return out;
}

/**
 * R6 snapshot: the mix as of `end` = the latest change with time <= end. History lives in audit_log (every setMix);
 * a reward_prefs row with no history (seeded directly) counts when its updated_at <= end. Otherwise the default.
 */
export async function mixesAt(accountIds: string[], end: Date, q: Tx = db): Promise<Map<string, Mix>> {
  const out = new Map<string, Mix>();
  if (accountIds.length === 0) return out;
  for (let i = 0; i < accountIds.length; i += 1000) {
    const ids = accountIds.slice(i, i + 1000);
    const hist = await q
      .select({ subject: auditLog.subject, details: auditLog.details })
      .from(auditLog)
      .where(
        and(eq(auditLog.action, MIX_ACTION), inArray(auditLog.subject, ids), lte(auditLog.createdAt, end)),
      )
      .orderBy(auditLog.subject, desc(auditLog.createdAt), desc(auditLog.id));
    for (const h of hist)
      if (h.subject && !out.has(h.subject))
        out.set(h.subject, parseStoredMix((h.details as { mix?: unknown })?.mix));
    const prefs = await q
      .select()
      .from(rewardPrefs)
      .where(and(inArray(rewardPrefs.accountId, ids), lte(rewardPrefs.updatedAt, end)));
    for (const p of prefs) if (!out.has(p.accountId)) out.set(p.accountId, parseStoredMix(p.mix));
  }
  for (const id of accountIds) if (!out.has(id)) out.set(id, { ...DEFAULT_MIX });
  return out;
}

/** Stores the mix (reward_prefs) and its history row (audit_log) in one transaction. */
export async function storeMix(accountId: string, mix: Mix, now = new Date()): Promise<void> {
  await db.transaction(async (tx) => {
    await tx
      .insert(rewardPrefs)
      .values({ accountId, mix, updatedAt: now })
      .onConflictDoUpdate({ target: rewardPrefs.accountId, set: { mix, updatedAt: now } });
    await tx.insert(auditLog).values({
      actor: accountId,
      action: MIX_ACTION,
      subject: accountId,
      details: { mix },
      createdAt: now,
    });
  });
}
