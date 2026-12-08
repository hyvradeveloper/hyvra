import { and, sql as dsql, eq, inArray, isNotNull, lt, notInArray } from 'drizzle-orm';
import { type Address, erc20Abi } from 'viem';
import { config } from '../../config';
import { db } from '../../db/client';
import { accounts, auditLog, cards, epochRoutes, epochs, hyperLinks, rewardLeaves } from '../../db/schema';
import type { Tx } from '../../db/types';
import { AppError } from '../../lib/errors';
import { publicClient } from '../../lib/viem';
import { mixesAt, splitByMix } from './mix';
import { eligibleSpend } from './spend';
import { asTier, owedFor, rewardSettings } from './tiers';
import {
  type AccountValue,
  type EngineResult,
  type EpochWindow,
  type Mix,
  type PerAccount,
  ROUTES,
  type Tier,
  zeroRoutes,
} from './types';

export const DAY_MS = 86_400_000;
export const E18 = 10n ** 18n;

// ------------------------------------------------------------------ R14 epoch windows

function launchMs(launch = rewardSettings.launchEpochStart): number {
  const ms = launch ? Date.parse(launch) : Number.NaN;
  if (!Number.isFinite(ms)) throw new AppError('CHAIN_STATE', 'LAUNCH_EPOCH_START is not set');
  return ms;
}

/** Full window of `epoch` (1-based): [L + (epoch-1)*24h, L + epoch*24h). */
export function windowFor(epoch: number, launch?: string): EpochWindow {
  if (!Number.isInteger(epoch) || epoch < 1) throw new Error('epoch starts at 1');
  const l = launchMs(launch);
  return { epoch, start: new Date(l + (epoch - 1) * DAY_MS), end: new Date(l + epoch * DAY_MS) };
}

/** The epoch whose window contains `now` (0 before launch). */
export function openEpoch(now: Date, launch?: string): number {
  const d = now.getTime() - launchMs(launch);
  return d < 0 ? 0 : Math.floor(d / DAY_MS) + 1;
}

/** The latest fully closed window at `now` (null before the first one closes). epoch = floor((end - L) / 24h). */
export function lastClosedWindow(now: Date, launch?: string): EpochWindow | null {
  const e = Math.floor((now.getTime() - launchMs(launch)) / DAY_MS);
  return e >= 1 ? windowFor(e, launch) : null;
}

/** The final run: closes the open window at the shutdown time (a shorter window). On an exact boundary it is the window that just closed. */
export function finalWindow(shutdown: Date, launch?: string): EpochWindow {
  const l = launchMs(launch);
  const d = shutdown.getTime() - l;
  if (d <= 0) throw new AppError('VALIDATION', 'shutdown is before the launch');
  const e = d % DAY_MS === 0 ? d / DAY_MS : Math.floor(d / DAY_MS) + 1;
  return { epoch: e, start: new Date(l + (e - 1) * DAY_MS), end: shutdown, final: true };
}

// ------------------------------------------------------------------ R4/R5 pure core

/**
 * Pure core. payable = min(pool, demand, maxPerRun). When demand > payable every account gets the same scale:
 * paid = floor(owed * payable / demand) (the exact ratio; scaleE18 = floor(payable * 1e18 / demand) is the reported
 * value and differs from it by at most 1 micro per account). sum(paid) <= payable, paid <= owed, and the dust
 * payable - sum(paid) is below the number of accounts. Credits (todo 15 fallbacks) ride on elysium:USDC unscaled.
 */
export function computeCore(
  accts: AccountValue[],
  mixes: Map<string, Mix>,
  poolMicros: bigint,
  maxPerRunMicros: bigint,
): Omit<EngineResult, 'window'> {
  const pool = poolMicros > 0n ? poolMicros : 0n;
  let demand = 0n;
  for (const a of accts) {
    if (a.owedMicros < 0n) throw new Error('owed below zero');
    demand += a.owedMicros;
  }
  let payable = pool < demand ? pool : demand;
  if (maxPerRunMicros < payable) payable = maxPerRunMicros;
  const scaled = demand > payable;
  const scaleE18 = scaled ? (payable * E18) / demand : E18;
  const routeTotals = zeroRoutes();
  const perAccount: PerAccount[] = [];
  let sumPaid = 0n;
  let credits = 0n;
  const sorted = [...accts].sort((a, b) =>
    a.accountId < b.accountId ? -1 : a.accountId > b.accountId ? 1 : 0,
  );
  for (const a of sorted) {
    const paid = scaled ? (a.owedMicros * payable) / demand : a.owedMicros;
    const mix = mixes.get(a.accountId) ?? { USDC: 100 };
    const byRoute = splitByMix(paid, mix, a.linked ?? false, false);
    for (const r of ROUTES) routeTotals[r] += byRoute[r];
    const credit = a.creditMicros ?? 0n;
    routeTotals['elysium:USDC'] += credit;
    credits += credit;
    sumPaid += paid;
    perAccount.push({ ...a, paidMicros: paid, byRoute });
  }
  return {
    poolMicros: pool,
    demandMicros: demand,
    payableMicros: payable,
    scaleE18,
    perAccount,
    routeTotals,
    dustMicros: payable - sumPaid,
    creditsMicros: credits,
  };
}

// ------------------------------------------------------------------ R12 pool (vault only)

/** Chain reads, swappable in tests. Only the vault's USDC balance is ever read as the reward source. */
export const engineDeps = {
  async usdcBalanceOf(holder: Address): Promise<bigint> {
    return publicClient.readContract({
      address: config.USDC_ADDRESS as Address,
      abi: erc20Abi,
      functionName: 'balanceOf',
      args: [holder],
    });
  },
  vaultAddress(): Address | null {
    return (config.REWARD_VAULT_ADDRESS || null) as Address | null;
  },
};

/** Statuses after which an epoch's draws are no longer reserved (posted on chain, or cancelled). */
const SETTLED_EPOCH = ['posted', 'published', 'final', 'vetoed'];

/**
 * Reserved = unpaid fallback credits (reward_leaves status 'fallback', set by todo 15; todo 14 marks them
 * 'fallback_paid' when the run that carries them posts) + route totals already drawn (epoch_routes.tx set) for an
 * epoch that is not posted yet, other than `epoch` itself.
 */
export async function reservedMicros(epoch: number, q: Tx = db): Promise<bigint> {
  const [f] = await q
    .select({ s: dsql<string>`coalesce(sum(${rewardLeaves.usd}), 0)` })
    .from(rewardLeaves)
    .where(and(eq(rewardLeaves.status, 'fallback'), lt(rewardLeaves.epoch, epoch)));
  const [d] = await q
    .select({ s: dsql<string>`coalesce(sum(${epochRoutes.usd}), 0)` })
    .from(epochRoutes)
    .innerJoin(epochs, eq(epochs.epoch, epochRoutes.epoch))
    .where(
      and(
        isNotNull(epochRoutes.tx),
        notInArray(epochs.status, SETTLED_EPOCH),
        dsql`${epochRoutes.epoch} <> ${epoch}`,
      ),
    );
  return BigInt(f?.s ?? '0') + BigInt(d?.s ?? '0');
}

/** Pool for a run (spec 6.1.3): vault USDC balance minus reserved. Any read failure throws: the run does not start. */
export async function readPool(epoch: number, q: Tx = db): Promise<bigint> {
  const vault = engineDeps.vaultAddress();
  if (!vault) throw new AppError('CHAIN_STATE', 'REWARD_VAULT_ADDRESS is not set');
  let bal: bigint;
  try {
    bal = await engineDeps.usdcBalanceOf(vault);
  } catch (err) {
    throw new AppError('UPSTREAM_UNAVAILABLE', `vault balance read failed: ${(err as Error).message}`);
  }
  const p = bal - (await reservedMicros(epoch, q));
  return p > 0n ? p : 0n;
}

// ------------------------------------------------------------------ DB reads

/** Unpaid fallback credits per account from epochs before `epoch`. */
export async function creditsBefore(epoch: number, q: Tx = db): Promise<Map<string, bigint>> {
  const rows = await q
    .select({ id: rewardLeaves.accountId, s: dsql<string>`sum(${rewardLeaves.usd})` })
    .from(rewardLeaves)
    .where(and(eq(rewardLeaves.status, 'fallback'), lt(rewardLeaves.epoch, epoch)))
    .groupBy(rewardLeaves.accountId);
  return new Map(rows.map((r) => [r.id, BigInt(r.s)]));
}

/**
 * Verified Hyperliquid link with no change pending (spec 3.7). With the HyperCore route off nobody counts as linked:
 * a saved USDC_HL share is computed (leaves, preview) as elysium:USDC, the same amount delivery pays on route_off (R11).
 */
export async function linkedAccounts(ids: string[], q: Tx = db): Promise<Set<string>> {
  if (ids.length === 0 || !rewardSettings.hypercoreRoute) return new Set();
  const rows = await q
    .select({
      id: hyperLinks.accountId,
      addr: hyperLinks.hyperAddress,
      at: hyperLinks.linkedAt,
      pend: hyperLinks.pendingAddress,
    })
    .from(hyperLinks)
    .where(inArray(hyperLinks.accountId, ids));
  return new Set(rows.filter((r) => r.addr && r.at && !r.pend).map((r) => r.id));
}

/** Indexer audit actions that carry the account's tier after the event (handlers.ts setTier). */
export const TIER_ACTIONS = ['staking.Staked', 'staking.UnstakeStarted', 'staking.Unstaked'];

/**
 * Minimum staking tier over the window (SECURITY.md: "Tiers in the reward engine use the minimum active stake over the
 * epoch from staking events"). Tier at the window start is the tier after the last staking event before it (0 when
 * there is none); every staking event inside [start, end) can only lower it. Events at or after the end are ignored, so
 * a stake made before the run computes (after the window closes) counts from the next epoch, and a stake added
 * mid-epoch counts only from the epoch after. A row without a tier counts as tier 0 (fail low).
 */
export async function minTiers(addresses: string[], w: EpochWindow, q: Tx = db): Promise<Map<string, Tier>> {
  const subs = [...new Set(addresses.map((a) => a.toLowerCase()))];
  const out = new Map<string, Tier>();
  if (subs.length === 0) return out;
  const rows = await q
    .select({ subject: auditLog.subject, details: auditLog.details })
    .from(auditLog)
    .where(
      and(
        inArray(auditLog.action, TIER_ACTIONS),
        inArray(auditLog.subject, subs),
        dsql`(${auditLog.details}->>'at')::timestamptz < ${w.end.toISOString()}::timestamptz`,
      ),
    );
  type Ev = { at: number; block: number; logIndex: number; tier: Tier };
  const bySub = new Map<string, Ev[]>();
  for (const r of rows) {
    const d = (r.details ?? {}) as Record<string, unknown>;
    const raw = Number(d.tier);
    const ev: Ev = {
      at: Date.parse(String(d.at)),
      block: Number(d.block ?? 0),
      logIndex: Number(d.logIndex ?? 0),
      tier: Number.isInteger(raw) && raw >= 0 && raw <= 3 ? asTier(raw) : (0 as Tier),
    };
    const list = bySub.get(r.subject as string) ?? [];
    list.push(ev);
    bySub.set(r.subject as string, list);
  }
  const start = w.start.getTime();
  for (const s of subs) {
    const evs = (bySub.get(s) ?? []).sort((a, b) => a.block - b.block || a.logIndex - b.logIndex);
    let atStart: Tier = 0 as Tier;
    let min: Tier | null = null;
    for (const e of evs) {
      if (e.at < start) atStart = e.tier;
      else min = min === null || e.tier < min ? e.tier : min;
    }
    out.set(s, (min === null || atStart < min ? atStart : min) as Tier);
  }
  return out;
}

/** DB reads for the window, then the pure core. Accounts with nothing owed and no credit are left out. Tier is minTiers, not accounts.tier. */
export async function computeEpoch(w: EpochWindow, poolMicros: bigint, q: Tx = db): Promise<EngineResult> {
  const holders = await q
    .select({ id: accounts.id, address: accounts.address, tier: accounts.tier })
    .from(accounts)
    .where(inArray(accounts.id, q.select({ id: cards.accountId }).from(cards)));
  const credits = await creditsBefore(w.epoch, q);
  const byId = new Map(holders.map((h) => [h.id, h]));
  const missing = [...credits.keys()].filter((id) => !byId.has(id));
  if (missing.length > 0) {
    const more = await q
      .select({ id: accounts.id, address: accounts.address, tier: accounts.tier })
      .from(accounts)
      .where(inArray(accounts.id, missing));
    for (const m of more) byId.set(m.id, m);
  }
  const tiers = await minTiers(
    [...byId.values()].map((h) => h.address),
    w,
    q,
  );
  const values: AccountValue[] = [];
  for (const h of byId.values()) {
    const s = await eligibleSpend(h.id, w, q);
    const tier = tiers.get(h.address.toLowerCase()) ?? (0 as Tier);
    const owed = owedFor(s.micros, tier);
    const credit = credits.get(h.id) ?? 0n;
    if (owed === 0n && credit === 0n) continue;
    values.push({
      accountId: h.id,
      address: h.address as Address,
      spendMicros: s.micros,
      tier,
      owedMicros: owed,
      method: s.method,
      creditMicros: credit,
    });
  }
  const ids = values.map((v) => v.accountId);
  const linked = await linkedAccounts(ids, q);
  for (const v of values) v.linked = linked.has(v.accountId);
  const mixes = await mixesAt(ids, w.end, q);
  return { window: w, ...computeCore(values, mixes, poolMicros, rewardSettings.maxPerRunMicros) };
}
