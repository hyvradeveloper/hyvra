import { and, eq, inArray, sql } from 'drizzle-orm';
import type { Hex } from 'viem';
import { config } from '../../config';
import { db } from '../../db/client';
import { sponsorBudget, sponsorSpend } from '../../db/schema';
import type { Db, Tx } from '../../db/types';
import { logger } from '../../lib/logger';
import { getRedis } from '../../lib/redis';
import { decodePrice, HYPE_PRICE_KEY, type LivePrice } from '../runner/price';

/**
 * maxOpMicros and perAccountDailyMicros are the SR-M1 caps (one op, one account per UTC day, held reservations
 * included); left out (some unit tests), that cap is off. defaultLimits() always sets them.
 */
export type SponsorLimits = {
  totalMicros: bigint;
  dailyMicros: bigint;
  perAccountDailyOps: number;
  maxOpMicros?: bigint;
  perAccountDailyMicros?: bigint;
};
export type SponsorRefusal =
  | 'daily_budget'
  | 'total_budget'
  | 'per_account'
  | 'per_account_usd'
  | 'op_cost'
  | 'call_shape'
  | 'price_stale';

export const defaultLimits = (): SponsorLimits => ({
  totalMicros: config.SPONSOR_TOTAL_BUDGET_USD_MICROS,
  dailyMicros: config.SPONSOR_DAILY_BUDGET_USD_MICROS,
  perAccountDailyOps: config.SPONSOR_PER_ACCOUNT_DAILY_OPS,
  maxOpMicros: config.SPONSOR_MAX_OP_USD_MICROS,
  perAccountDailyMicros: config.SPONSOR_PER_ACCOUNT_DAILY_USD_MICROS,
});

/** Sponsorship pauses (ops go unsponsored) when the HYPE price is older than this. */
export const PRICE_MAX_AGE_S = 600;
const WEI = 10n ** 18n;

/** USD micros for a cost in wei at a HYPE price in USD micros, rounded up (the budget never under-counts). */
export function usdMicrosOf(costWei: bigint, hypeUsdMicros: bigint): bigint {
  if (costWei <= 0n || hypeUsdMicros <= 0n) return 0n;
  return (costWei * hypeUsdMicros + WEI - 1n) / WEI;
}

export const utcDay = (now: Date): string => now.toISOString().slice(0, 10);

/**
 * When the SPONSOR_HYPE_USD_MICROS constant was taken as "the price": this process's start. There is no live
 * price source yet, so the constant ages from boot like any quote and goes stale after PRICE_MAX_AGE_S; from then
 * on callers refuse sponsorship ('price_stale', ops go unsponsored) instead of under-counting the USD budget if
 * HYPE rises (fail closed, audit quick-1 L-6).
 */
export const CONSTANT_PRICE_AT = new Date();

let warned = false;
/** Todo 14 (audit fix L-6): the live guarded HYPE price, refreshed from Redis (written by the worker's runner:price job). */
let live: LivePrice | null = null;
let lastPull = 0;
const PULL_EVERY_MS = 10_000;

/** Adopt a newer live price (the Redis pull calls this; tests may too). Older or invalid prices are ignored. */
export function setLiveHypePrice(p: LivePrice | null): void {
  if (p === null) {
    live = null;
    return;
  }
  if (p.usdMicros <= 0n) return;
  if (!live || p.at.getTime() > live.at.getTime()) live = p;
}

/** Pulls the worker's latest price from Redis at most every 10 s, in the background (hypePrice stays sync). */
export async function pullLiveHypePrice(nowMs = Date.now()): Promise<void> {
  if (nowMs - lastPull < PULL_EVERY_MS) return;
  lastPull = nowMs;
  try {
    setLiveHypePrice(decodePrice(await getRedis().get(HYPE_PRICE_KEY)));
  } catch {
    // Redis down: keep the last price; it goes stale on its own (fail closed)
  }
}

/**
 * HYPE price for sponsor costs: the live price from the runner's TWAP guard (todo 14) with its read time, when one
 * is newer than `priceAt`; otherwise the SPONSOR_HYPE_USD_MICROS constant stamped at `priceAt` (process start),
 * never at `now`, so `priceFresh` refuses sponsorship once neither is younger than PRICE_MAX_AGE_S.
 */
export function hypePrice(
  now = new Date(),
  priceAt: Date = CONSTANT_PRICE_AT,
): { usdMicros: bigint; at: Date } {
  void pullLiveHypePrice(now.getTime());
  if (live && live.at.getTime() > priceAt.getTime()) return { usdMicros: live.usdMicros, at: live.at };
  if (!warned) {
    warned = true;
    logger.warn(
      { usdMicros: String(config.SPONSOR_HYPE_USD_MICROS), stalesAfterS: PRICE_MAX_AGE_S },
      'sponsor uses the constant HYPE price until a live price arrives; sponsorship stops when it is stale',
    );
  }
  return { usdMicros: config.SPONSOR_HYPE_USD_MICROS, at: priceAt };
}

export function priceFresh(at: Date, now: Date): boolean {
  return now.getTime() - at.getTime() <= PRICE_MAX_AGE_S * 1000 && at.getTime() <= now.getTime() + 5_000;
}

type Budget = { spent: bigint; reserved: bigint };

async function lockBudget(tx: Tx, key: string): Promise<Budget> {
  await tx.insert(sponsorBudget).values({ key }).onConflictDoNothing();
  const rows = await tx.execute<{ spent_micros: string; reserved_micros: string }>(
    sql`select spent_micros, reserved_micros from sponsor_budget where key = ${key} for update`,
  );
  const row = rows[0];
  if (!row) throw new Error('budget row missing');
  return { spent: BigInt(row.spent_micros), reserved: BigInt(row.reserved_micros) };
}

async function addToBudget(tx: Tx, key: string, spent: bigint, reserved: bigint): Promise<void> {
  await tx
    .update(sponsorBudget)
    .set({
      spentMicros: sql`${sponsorBudget.spentMicros} + ${spent.toString()}::bigint`,
      reservedMicros: sql`${sponsorBudget.reservedMicros} + ${reserved.toString()}::bigint`,
      updatedAt: new Date(),
    })
    .where(eq(sponsorBudget.key, key));
}

type AccountDay = { ops: number; micros: bigint };

/**
 * The account's sponsored ops today and their USD: a held reservation (status reserved, sent or not) counts at its
 * reserved amount, a settled op at its actual cost (SR-M1: an unsent op still holds its share of the cap).
 */
async function accountToday(tx: Pick<Db, 'select'>, accountId: string, day: string): Promise<AccountDay> {
  const [row] = await tx
    .select({
      n: sql<string>`count(*)`,
      micros: sql<string>`coalesce(sum(case when ${sponsorSpend.status} = 'reserved' then ${sponsorSpend.reservedMicros} else coalesce(${sponsorSpend.actualMicros}, 0) end), 0)`,
    })
    .from(sponsorSpend)
    .where(
      and(
        eq(sponsorSpend.accountId, accountId),
        eq(sponsorSpend.day, day),
        inArray(sponsorSpend.status, ['reserved', 'settled']),
      ),
    );
  return { ops: Number(row?.n ?? 0), micros: BigInt(row?.micros ?? '0') };
}

function check(
  total: Budget,
  day: Budget,
  cost: bigint,
  acct: AccountDay,
  limits: SponsorLimits,
): SponsorRefusal | null {
  if (limits.maxOpMicros !== undefined && cost > limits.maxOpMicros) return 'op_cost';
  if (acct.ops >= limits.perAccountDailyOps) return 'per_account';
  if (limits.perAccountDailyMicros !== undefined && acct.micros + cost > limits.perAccountDailyMicros)
    return 'per_account_usd';
  if (total.spent + total.reserved + cost > limits.totalMicros) return 'total_budget';
  if (day.spent + day.reserved + cost > limits.dailyMicros) return 'daily_budget';
  return null;
}

/** Read-only pre-check (no reservation). The binding check is reserveSponsor. */
export async function sponsorAllowed(
  estimatedCostWei: bigint,
  hypeUsdMicros: bigint,
  now: Date,
  accountId?: string,
  limits: SponsorLimits = defaultLimits(),
): Promise<{ ok: true } | { ok: false; reason: SponsorRefusal }> {
  const cost = usdMicrosOf(estimatedCostWei, hypeUsdMicros);
  const day = utcDay(now);
  const rows = await db
    .select()
    .from(sponsorBudget)
    .where(inArray(sponsorBudget.key, ['total', day]));
  const get = (k: string): Budget => {
    const r = rows.find((x) => x.key === k);
    return { spent: r?.spentMicros ?? 0n, reserved: r?.reservedMicros ?? 0n };
  };
  const acct = accountId ? await accountToday(db, accountId, day) : { ops: 0, micros: 0n };
  const reason = check(get('total'), get(day), cost, acct, limits);
  return reason ? { ok: false, reason } : { ok: true };
}

/**
 * Reserves the estimated cost under the per-op USD cap, the daily and all-time caps and the per-account op and USD
 * quotas (SR-M1), in one transaction with
 * the budget rows locked FOR UPDATE ('total' first, then the day, always in that order).
 */
export async function reserveSponsor(input: {
  prepId: string;
  accountId: string;
  purpose: string;
  estimatedCostWei: bigint;
  hypeUsdMicros: bigint;
  now: Date;
  limits?: SponsorLimits;
}): Promise<{ ok: true; reservedMicros: bigint } | { ok: false; reason: SponsorRefusal }> {
  const limits = input.limits ?? defaultLimits();
  const cost = usdMicrosOf(input.estimatedCostWei, input.hypeUsdMicros);
  const day = utcDay(input.now);
  return db.transaction(async (tx) => {
    const total = await lockBudget(tx, 'total');
    const today = await lockBudget(tx, day);
    const acct = await accountToday(tx, input.accountId, day);
    const reason = check(total, today, cost, acct, limits);
    if (reason) return { ok: false as const, reason };
    await tx.insert(sponsorSpend).values({
      prepId: input.prepId,
      accountId: input.accountId,
      purpose: input.purpose,
      day,
      status: 'reserved',
      reservedMicros: cost,
      hypeUsdMicros: input.hypeUsdMicros,
    });
    await addToBudget(tx, 'total', 0n, cost);
    await addToBudget(tx, day, 0n, cost);
    return { ok: true as const, reservedMicros: cost };
  });
}

/**
 * Pimlico singleton verifying paymaster (v0.7) `paymasterData`: 1 byte mode/allow-all-bundlers, then validUntil
 * (uint48) and validAfter (uint48), then the mode's tail and the signature. The same 13-byte head is used in both modes.
 * Returns the signature's expiry, or null when the data is too short or validUntil is 0 (no expiry): the settle job
 * then never releases the reservation by time, only settles it from a receipt (ind1-M1).
 */
export function paymasterValidUntil(paymasterData: Hex | undefined): Date | null {
  if (!paymasterData || paymasterData.length < 2 + 2 * 13) return null;
  const until = Number.parseInt(paymasterData.slice(4, 16), 16);
  return until > 0 ? new Date(until * 1000) : null;
}

/**
 * Binds a reservation to its UserOp hash at prepare time (ind1-M1), before the signed op reaches the client, so the
 * settle job can settle it from the on-chain receipt whoever submits it. `validUntil` is the paymaster signature's
 * expiry: until then the op can still be mined, so the reservation is held.
 */
export async function attachUserOpHash(
  prepId: string,
  userOpHash: Hex,
  validUntil: Date | null = null,
): Promise<void> {
  try {
    await db
      .update(sponsorSpend)
      .set({ userOpHash: userOpHash.toLowerCase(), validUntil, updatedAt: new Date() })
      .where(and(eq(sponsorSpend.prepId, prepId), eq(sponsorSpend.status, 'reserved')));
  } catch (err) {
    // the identical op (same hash) was prepared twice: the first reservation covers it, free this one
    const code =
      (err as { code?: string; cause?: { code?: string } }).cause?.code ?? (err as { code?: string }).code;
    if (code !== '23505') throw err;
    await releaseSponsor(prepId);
  }
}

type Finish = { kind: 'settle'; actualWei: bigint; hypeUsdMicros?: bigint } | { kind: 'release' };

async function finish(where: { prepId: string } | { userOpHash: Hex }, how: Finish): Promise<boolean> {
  const cond =
    'prepId' in where
      ? eq(sponsorSpend.prepId, where.prepId)
      : eq(sponsorSpend.userOpHash, where.userOpHash.toLowerCase());
  const [peek] = await db.select({ day: sponsorSpend.day }).from(sponsorSpend).where(cond);
  if (!peek) return false;
  return db.transaction(async (tx) => {
    await lockBudget(tx, 'total');
    await lockBudget(tx, peek.day);
    const rows = await tx.select().from(sponsorSpend).where(cond).for('update');
    const row = rows[0];
    if (row?.status !== 'reserved') return false;
    let actual = 0n;
    if (how.kind === 'settle') {
      actual = usdMicrosOf(how.actualWei, how.hypeUsdMicros ?? row.hypeUsdMicros);
      if (actual > row.reservedMicros) {
        logger.error(
          { prepId: row.prepId, actual: String(actual), reserved: String(row.reservedMicros) },
          'sponsored op cost more than reserved',
        );
      }
    }
    await tx
      .update(sponsorSpend)
      .set({
        status: how.kind === 'settle' ? 'settled' : 'released',
        actualMicros: how.kind === 'settle' ? actual : null,
        updatedAt: new Date(),
      })
      .where(eq(sponsorSpend.id, row.id));
    await addToBudget(tx, 'total', actual, -row.reservedMicros);
    await addToBudget(tx, row.day, actual, -row.reservedMicros);
    return true;
  });
}

/** Settles a sponsored op to its actual on-chain cost (from the UserOp receipt). */
export async function recordSponsored(
  accountId: string,
  userOpHash: Hex,
  actualCostWei: bigint,
  hypeUsdMicros: bigint,
): Promise<void> {
  const [row] = await db
    .select({ accountId: sponsorSpend.accountId })
    .from(sponsorSpend)
    .where(eq(sponsorSpend.userOpHash, userOpHash.toLowerCase()));
  if (!row || row.accountId !== accountId) return;
  await finish({ userOpHash }, { kind: 'settle', actualWei: actualCostWei, hypeUsdMicros });
}

export const settleByPrep = (prepId: string, actualWei: bigint) =>
  finish({ prepId }, { kind: 'settle', actualWei });
/** Releases a reservation whose op never reached the client, or whose paymaster signature expired unmined. */
export const releaseSponsor = (prepId: string) => finish({ prepId }, { kind: 'release' });
