import { and, count, desc, eq, inArray, isNotNull, sql } from 'drizzle-orm';
import { type Address, erc20Abi, getAddress } from 'viem';
import { config } from '../../config';
import { db } from '../../db/client';
import {
  CARD_PAYMENT_STATUSES,
  cardPayments,
  epochRoutes,
  epochs,
  floats,
  reloadOrders,
  sponsorBudget,
} from '../../db/schema';
import { contractAddresses } from '../../lib/contracts';
import { publicClient } from '../../lib/viem';
import { defaultLimits, utcDay } from '../accounts/sponsor';
import { readStatus } from '../indexer/cursor';
import { escrow, utcDayOf } from '../reload/escrow';
import { relayPaymentsInFlight } from '../reload/invoicePay';
import { geofenceState, geoSettings } from '../risk/geofence';
import { getProgramState } from '../risk/state';

export type PublicStatus = {
  program: { active: 'primary' | 'backup' | 'paused'; bin: string | null; note: string };
  floats: Array<{ chain: string; asset: string; balance: string; at: string }>;
  pool: { vaultUsdc: string; at: string; stale?: true };
  lastRun: { epoch: number; status: string; postedTx: string | null; leavesUrl: string } | null;
  escrow: { openOrders: number; openUsdc: string; at: string; stale?: true };
  caps: { perReload: string; perAccountDay: string; globalDay: string; globalDayLeft: string; stale?: true };
  sponsor: { leftToday: string };
  /** BACKLOG 111: izipay invoices sent through Relay and not yet settled (count and USDC in, micros). */
  relayPayments: { inFlight: number; usdcIn: string };
  /** Issue fee step 11: direct card payments (issue and top-up) by state, counts only. */
  cardPayments: Record<(typeof CARD_PAYMENT_STATUSES)[number], number>;
  /**
   * F12: the card geofence. Off (missing, unreadable or stale country database) means the country of a card order is
   * unknown; with cardsFailClosed every card order is then refused.
   */
  geofence: ReturnType<typeof geofenceState> & { cardsFailClosed: boolean };
  /** The $HYVR token address once the team has set HYVR_TOKEN_ADDRESS; null before. */
  token: { address: string | null };
  /** Seconds since the indexer's last pass; -1 when it has never run. */
  indexerLagSec: number;
  generatedAt: string;
};

/** R12: every chain read the status needs, one RPC call each (five in all, never more than six per refresh). */
export const statusDeps = {
  now: () => new Date(),
  cacheMs: config.STATUS_CACHE_SEC * 1000,
  maxRpcPerRefresh: 6,
  tokenAddress: (): string | null => config.HYVR_TOKEN_ADDRESS || null,
  async vaultUsdc(): Promise<bigint> {
    const vault = contractAddresses().vault;
    if (!vault) throw new Error('vault not configured');
    return publicClient.readContract({
      address: getAddress(config.USDC_ADDRESS),
      abi: erc20Abi,
      functionName: 'balanceOf',
      args: [vault],
    });
  },
  async escrowUsdc(): Promise<bigint> {
    const e = escrow();
    if (!e) throw new Error('escrow not configured');
    return publicClient.readContract({
      address: getAddress(config.USDC_ADDRESS),
      abi: erc20Abi,
      functionName: 'balanceOf',
      args: [e.address as Address],
    });
  },
  limits: async () => {
    const e = escrow();
    if (!e) throw new Error('escrow not configured');
    return e.limits();
  },
  chainNow: async () => {
    const e = escrow();
    if (!e) throw new Error('escrow not configured');
    return e.chainNow();
  },
  usedGlobalDay: async (day: number) => {
    const e = escrow();
    if (!e) throw new Error('escrow not configured');
    return e.usedGlobalDay(day);
  },
};

type Held<T> = { value: T; at: Date };
type Last = {
  vault?: Held<bigint>;
  escrowUsdc?: Held<bigint>;
  limits?: Held<{ perReload: bigint; perAccountDay: bigint; globalDay: bigint }>;
  usedGlobal?: Held<bigint>;
};
let last: Last = {};
let cache: { at: number; value: PublicStatus } | null = null;
export const resetStatusCache = () => {
  last = {};
  cache = null;
};

const EPOCH0 = new Date(0);
const iso = (d: Date) => d.toISOString();

async function refreshChain(
  now: Date,
): Promise<{ stale: { pool: boolean; escrow: boolean; caps: boolean } }> {
  const day = utcDayOf(BigInt(Math.floor(now.getTime() / 1000)));
  let calls = 0;
  const run = async <T>(fn: () => Promise<T>): Promise<T | undefined> => {
    if (calls >= statusDeps.maxRpcPerRefresh) return undefined;
    calls++;
    try {
      return await fn();
    } catch {
      return undefined;
    }
  };
  const [vault, esc, lim, chainNow] = await Promise.all([
    run(statusDeps.vaultUsdc),
    run(statusDeps.escrowUsdc),
    run(statusDeps.limits),
    run(statusDeps.chainNow),
  ]);
  const used = await run(() => statusDeps.usedGlobalDay(chainNow !== undefined ? utcDayOf(chainNow) : day));
  if (vault !== undefined) last.vault = { value: vault, at: now };
  if (esc !== undefined) last.escrowUsdc = { value: esc, at: now };
  if (lim !== undefined)
    last.limits = {
      value: {
        perReload: lim.maxPerReload,
        perAccountDay: lim.maxPerAccountDay,
        globalDay: lim.maxGlobalDay,
      },
      at: now,
    };
  if (used !== undefined) last.usedGlobal = { value: used, at: now };
  return {
    stale: {
      pool: vault === undefined,
      escrow: esc === undefined,
      caps: lim === undefined || used === undefined,
    },
  };
}

async function build(now: Date): Promise<PublicStatus> {
  const { stale } = await refreshChain(now);
  const program = await getProgramState();
  const relayRows = await relayPaymentsInFlight();
  const floatRows = await db.execute<{ chain: string; asset: string; balance: string; at: Date }>(sql`
    select distinct on (chain, asset) chain, asset, balance::text as balance, at
    from ${floats} order by chain, asset, at desc`);
  const [run] = await db
    .select({ epoch: epochs.epoch, status: epochs.status })
    .from(epochs)
    // BACKLOG 59 (20c finding 2): a finished run ends 'published' (runner/publish.ts); reading only posted/final showed
    // lastRun null after every run. Draft and vetoed epochs are not a last run.
    .where(inArray(epochs.status, ['posted', 'published', 'final']))
    .orderBy(desc(epochs.epoch))
    .limit(1);
  let postedTx: string | null = null;
  if (run) {
    const [r] = await db
      .select({ tx: epochRoutes.tx })
      .from(epochRoutes)
      .where(and(eq(epochRoutes.epoch, run.epoch), isNotNull(epochRoutes.tx)))
      .limit(1);
    postedTx = r?.tx ?? null;
  }
  const [open] = await db.select({ n: count() }).from(reloadOrders).where(eq(reloadOrders.status, 'open'));
  const payCounts = await db
    .select({ status: cardPayments.status, n: count() })
    .from(cardPayments)
    .groupBy(cardPayments.status);
  const cardPaymentCounts = Object.fromEntries(
    CARD_PAYMENT_STATUSES.map((st) => [st, payCounts.find((r) => r.status === st)?.n ?? 0]),
  ) as PublicStatus['cardPayments'];
  const lim = defaultLimits();
  const budgets = await db
    .select()
    .from(sponsorBudget)
    .where(inArray(sponsorBudget.key, ['total', utcDay(now)]));
  const used = (k: string) => {
    const b = budgets.find((x) => x.key === k);
    return b ? BigInt(b.spentMicros) + BigInt(b.reservedMicros) : 0n;
  };
  const dayLeft = lim.dailyMicros - used(utcDay(now));
  const totalLeft = lim.totalMicros - used('total');
  const sponsorLeft = dayLeft < totalLeft ? dayLeft : totalLeft;
  const ix = await readStatus(db, now);
  const l = last.limits;
  const globalLeft =
    l && last.usedGlobal
      ? l.value.globalDay > last.usedGlobal.value
        ? l.value.globalDay - last.usedGlobal.value
        : 0n
      : 0n;
  return {
    program: {
      active: program.ordersPaused || program.active === 'paused' ? 'paused' : program.active,
      bin: program.bin,
      note: program.note,
    },
    floats: floatRows.map((r) => ({
      chain: r.chain,
      asset: r.asset,
      balance: String(r.balance).split('.')[0] as string,
      at: iso(new Date(r.at)),
    })),
    pool: {
      vaultUsdc: (last.vault?.value ?? 0n).toString(),
      at: iso(last.vault?.at ?? EPOCH0),
      ...(stale.pool ? { stale: true as const } : {}),
    },
    lastRun: run
      ? { epoch: run.epoch, status: run.status, postedTx, leavesUrl: `/v1/epochs/${run.epoch}/leaves.json` }
      : null,
    relayPayments: {
      inFlight: relayRows.length,
      usdcIn: relayRows.reduce((sum, r) => sum + BigInt(r.amountIn || '0'), 0n).toString(),
    },
    cardPayments: cardPaymentCounts,
    escrow: {
      openOrders: open?.n ?? 0,
      openUsdc: (last.escrowUsdc?.value ?? 0n).toString(),
      at: iso(last.escrowUsdc?.at ?? EPOCH0),
      ...(stale.escrow ? { stale: true as const } : {}),
    },
    caps: {
      perReload: (l?.value.perReload ?? 0n).toString(),
      perAccountDay: (l?.value.perAccountDay ?? 0n).toString(),
      globalDay: (l?.value.globalDay ?? 0n).toString(),
      globalDayLeft: globalLeft.toString(),
      ...(stale.caps ? { stale: true as const } : {}),
    },
    sponsor: { leftToday: (sponsorLeft > 0n ? sponsorLeft : 0n).toString() },
    geofence: { ...geofenceState(), cardsFailClosed: geoSettings.cardFailClosed },
    token: { address: statusDeps.tokenAddress() },
    indexerLagSec: ix.lagMs === null ? -1 : Math.round(ix.lagMs / 1000),
    generatedAt: iso(now),
  };
}

/** R12/R13: cached 15 s; aggregate numbers only, never an account id (the one address is the public $HYVR token). */
export async function getPublicStatus(): Promise<PublicStatus> {
  const now = statusDeps.now();
  if (cache && now.getTime() - cache.at < statusDeps.cacheMs) return cache.value;
  const value = await build(now);
  cache = { at: now.getTime(), value };
  return value;
}
