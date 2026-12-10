import { and, eq, gte, lt, ne, notInArray, sql } from 'drizzle-orm';
import { config } from '../../config';
import { db } from '../../db/client';
import { accounts, cardPayments, reloadOrders } from '../../db/schema';

/** An order's deadline is its open time plus the 15 minute window (reload/quote.ts DEADLINE_SEC). */
const ORDER_WINDOW_SEC = 900;

export const velocitySettings = {
  accountDayMicros: config.RISK_ACCOUNT_DAY_MICROS,
  globalDayMicros: config.RISK_GLOBAL_DAY_MICROS,
  newAccountDays: config.RISK_NEW_ACCOUNT_DAYS,
};

export const utcDayStart = (now: Date): Date =>
  new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));

async function usedToday(now: Date, accountId?: string): Promise<bigint> {
  const from = new Date(utcDayStart(now).getTime() + ORDER_WINDOW_SEC * 1000);
  const to = new Date(from.getTime() + 86_400_000);
  const [r] = await db
    .select({ n: sql<string>`coalesce(sum(${reloadOrders.amount}), 0)` })
    .from(reloadOrders)
    .where(
      and(
        gte(reloadOrders.deadline, from),
        lt(reloadOrders.deadline, to),
        ne(reloadOrders.status, 'refunded'),
        accountId ? eq(reloadOrders.accountId, accountId) : undefined,
      ),
    );
  // issue fee design 4: direct top-ups (paid from the account through Relay) opened today count, except those that
  // moved nothing (expired) or came back (refunded)
  const dayFrom = utcDayStart(now);
  const [d] = await db
    .select({ n: sql<string>`coalesce(sum(${cardPayments.amount}), 0)` })
    .from(cardPayments)
    .where(
      and(
        eq(cardPayments.kind, 'topup'),
        gte(cardPayments.createdAt, dayFrom),
        lt(cardPayments.createdAt, new Date(dayFrom.getTime() + 86_400_000)),
        notInArray(cardPayments.status, ['expired', 'refunded']),
        accountId ? eq(cardPayments.accountId, accountId) : undefined,
      ),
    );
  const whole = (v: string | undefined) => BigInt((v ?? '0').split('.')[0] as string);
  return whole(r?.n) + whole(d?.n);
}

export type VelocityResult =
  | { ok: true; accountLeft: bigint | null; globalLeft: bigint }
  | { ok: false; reason: 'velocity_day' | 'velocity_global'; left: bigint };

/**
 * R6: mirrors the contract's day caps so the API can refuse before building the UserOp and say how much is left.
 * The per-account cap applies to accounts younger than RISK_NEW_ACCOUNT_DAYS (all of them in a 2-day run); the global
 * cap to everyone. The on-chain caps (todo 02) stay the real limit.
 */
export async function checkVelocity(
  accountId: string,
  amountMicros: bigint,
  now = new Date(),
): Promise<VelocityResult> {
  const [acct] = await db
    .select({ createdAt: accounts.createdAt })
    .from(accounts)
    .where(eq(accounts.id, accountId));
  const ageDays = acct ? (now.getTime() - acct.createdAt.getTime()) / 86_400_000 : 0;
  const globalUsed = await usedToday(now);
  const globalLeft =
    velocitySettings.globalDayMicros > globalUsed ? velocitySettings.globalDayMicros - globalUsed : 0n;
  let accountLeft: bigint | null = null;
  if (ageDays < velocitySettings.newAccountDays) {
    const used = await usedToday(now, accountId);
    accountLeft = velocitySettings.accountDayMicros > used ? velocitySettings.accountDayMicros - used : 0n;
    if (amountMicros > accountLeft) return { ok: false, reason: 'velocity_day', left: accountLeft };
  }
  if (amountMicros > globalLeft) return { ok: false, reason: 'velocity_global', left: globalLeft };
  return { ok: true, accountLeft, globalLeft };
}
