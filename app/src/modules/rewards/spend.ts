import { and, asc, eq, gte, lt, lte } from 'drizzle-orm';
import { db } from '../../db/client';
import { cardBalances, cardOperations, cardPayments, cards, cardTxns, reloadOrders } from '../../db/schema';
import type { Tx } from '../../db/types';
import { rewardSettings } from './tiers';
import type { EpochWindow, SpendMethod } from './types';

/** Supplier statuses that mean the money moved (cards/domain.ts normalises to these). */
export const SETTLED = new Set(['settled', 'success', 'completed']);

export type FeedTxn = { at: Date; amount: bigint; currency: string; mcc: string | null; status: string };

/**
 * R1, pure: settled USD rows in [start, end). card_txns stores debits negative and credits positive (reconcile.ts).
 * Purchases add, merchant refunds (a credit with an MCC) subtract, excluded MCCs are removed on both sides, card
 * loads (a credit with no MCC, e.g. a Hyvra reload) are ignored. Floored at 0.
 */
export function feedSpend(
  txns: FeedTxn[],
  w: { start: Date; end: Date },
  excluded: readonly string[],
): bigint {
  const net = feedNet(txns, w, excluded);
  return net > 0n ? net : 0n;
}

/** R1 before the floor: purchases minus merchant refunds in [start, end); negative when refunds exceed purchases. */
export function feedNet(txns: FeedTxn[], w: { start: Date; end: Date }, excluded: readonly string[]): bigint {
  const ex = new Set(excluded);
  let net = 0n;
  for (const t of txns) {
    if (t.at < w.start || t.at >= w.end) continue;
    if (t.currency !== 'USD' || !SETTLED.has(t.status)) continue;
    if (t.mcc !== null && ex.has(t.mcc)) continue;
    if (t.amount < 0n) net += -t.amount;
    else if (t.mcc !== null) net -= t.amount;
  }
  return net;
}

const DAY_MS = 86_400_000;

/**
 * SR-L6 (deep review 2026-12-08), pure: refunds that a closed earlier window could not absorb (more refunds than
 * purchases there, e.g. a purchase paid cashback in run N and refunded in window N+1 with nothing else bought) carry
 * forward and are netted against the next windows' spend, so a purchase refunded after its run does not keep its
 * cashback. Over windows 1..epoch-1 in order: carry = max(0, carry - net_k). Deterministic: a replayed run computes
 * the same carry from the same card_txns rows.
 */
export function refundCarry(
  txns: FeedTxn[],
  epoch: number,
  launchMs: number,
  excluded: readonly string[],
): bigint {
  let carry = 0n;
  for (let k = 1; k < epoch; k++) {
    const net = feedNet(
      txns,
      { start: new Date(launchMs + (k - 1) * DAY_MS), end: new Date(launchMs + k * DAY_MS) },
      excluded,
    );
    carry = carry - net > 0n ? carry - net : 0n;
  }
  return carry;
}

const launchOf = (): number | null => {
  const ms = rewardSettings.launchEpochStart ? Date.parse(rewardSettings.launchEpochStart) : Number.NaN;
  return Number.isFinite(ms) ? ms : null;
};

/** SR-L6: subtracts the refund carry from a window's spend, floored at 0. */
const afterCarry = (micros: bigint, carry: bigint): bigint => (micros > carry ? micros - carry : 0n);

/**
 * R2, pure. Spec 6.1.1: per reload, (balance before reload + reload) - balance before the next reload, floored at 0;
 * the last interval is closed by the latest balance. A sample counts as "before" a reload when at < reload time and
 * as "after" when at > reload time (a sample at the same instant is ambiguous and ignored). Reloads with no sample
 * between them are merged into one. An interval with no later sample proves nothing and counts 0. The total is
 * capped at the sum reloaded: the fallback only credits spend of money loaded in the window.
 */
export function spentReloadFallback(
  balances: Array<{ at: Date; balance: bigint }>,
  reloads: Array<{ at: Date; amount: bigint }>,
): bigint {
  const bs = [...balances].sort((a, b) => a.at.getTime() - b.at.getTime());
  const rs = [...reloads].filter((r) => r.amount > 0n).sort((a, b) => a.at.getTime() - b.at.getTime());
  if (rs.length === 0) return 0n;
  const latestBefore = (t: number) => {
    let found: { at: Date; balance: bigint } | undefined;
    for (const b of bs) if (b.at.getTime() < t) found = b;
    return found;
  };
  // merge reloads with no balance sample strictly between them
  const groups: Array<{ at: Date; amount: bigint }> = [];
  for (const r of rs) {
    const last = groups.at(-1);
    if (last) {
      const t0 = last.at.getTime();
      const t1 = r.at.getTime();
      if (!bs.some((b) => b.at.getTime() > t0 && b.at.getTime() < t1)) {
        last.amount += r.amount;
        continue;
      }
    }
    groups.push({ at: r.at, amount: r.amount });
  }
  let total = 0n;
  let reloaded = 0n;
  for (let i = 0; i < groups.length; i++) {
    const g = groups[i] as { at: Date; amount: bigint };
    reloaded += g.amount;
    const t = g.at.getTime();
    const before = latestBefore(t)?.balance ?? 0n;
    const next = groups[i + 1];
    const close = next ? latestBefore(next.at.getTime()) : bs.at(-1);
    if (!close || close.at.getTime() <= t) continue;
    const spent = before + g.amount - close.balance;
    if (spent > 0n) total += spent;
  }
  return total > reloaded ? reloaded : total;
}

/** True when the card synced at least every `gapSec` across the window (card_balances rows are written each sync). */
export function feedCovers(syncTimes: Date[], w: { start: Date; end: Date }, gapSec: number): boolean {
  const pts = [
    w.start.getTime(),
    ...syncTimes.map((d) => d.getTime()).filter((t) => t > w.start.getTime() && t <= w.end.getTime()),
    w.end.getTime(),
  ].sort((a, b) => a - b);
  for (let i = 1; i < pts.length; i++)
    if ((pts[i] as number) - (pts[i - 1] as number) > gapSec * 1000) return false;
  return true;
}

/** One card's eligible spend: the feed when it has rows in the window and no sync gap, else spent-reload. */
export async function cardSpend(
  cardId: string,
  w: EpochWindow,
  q: Tx = db,
): Promise<{ micros: bigint; method: SpendMethod }> {
  const carry = await cardRefundCarry(cardId, w, q);
  const txns = await q
    .select({
      at: cardTxns.at,
      amount: cardTxns.amount,
      currency: cardTxns.currency,
      mcc: cardTxns.mcc,
      status: cardTxns.status,
    })
    .from(cardTxns)
    .where(and(eq(cardTxns.cardId, cardId), gte(cardTxns.at, w.start), lt(cardTxns.at, w.end)));
  const bals = await q
    .select({ at: cardBalances.at, balance: cardBalances.balance })
    .from(cardBalances)
    .where(and(eq(cardBalances.cardId, cardId), lte(cardBalances.at, w.end)))
    .orderBy(asc(cardBalances.at));
  const balances = bals.map((b) => ({ at: b.at, balance: BigInt(b.balance) }));
  if (
    txns.length > 0 &&
    feedCovers(
      balances.map((b) => b.at),
      w,
      rewardSettings.feedGapSec,
    )
  ) {
    const feed = txns.map((t) => ({ ...t, amount: BigInt(t.amount), currency: t.currency.trim() }));
    return { micros: afterCarry(feedSpend(feed, w, rewardSettings.excludedMccs), carry), method: 'feed' };
  }
  // reload time = when the filler recorded the card credit (card_operations.updated_at of the filled reload)
  const rl = await q
    .select({ at: cardOperations.updatedAt, amount: reloadOrders.amount })
    .from(reloadOrders)
    .innerJoin(
      cardOperations,
      and(
        eq(cardOperations.reloadOrderId, reloadOrders.id),
        eq(cardOperations.kind, 'reload'),
        eq(cardOperations.status, 'filled'),
      ),
    )
    .where(
      and(
        eq(reloadOrders.cardId, cardId),
        eq(reloadOrders.status, 'filled'),
        gte(cardOperations.updatedAt, w.start),
        lt(cardOperations.updatedAt, w.end),
      ),
    );
  // issue fee step 11: a completed direct top-up (paid from the account through Relay) loaded its on-card amount at
  // its done time
  const direct = await q
    .select({ at: cardPayments.doneAt, amount: cardPayments.onCardAmount })
    .from(cardPayments)
    .where(
      and(
        eq(cardPayments.cardId, cardId),
        eq(cardPayments.kind, 'topup'),
        eq(cardPayments.status, 'done'),
        gte(cardPayments.doneAt, w.start),
        lt(cardPayments.doneAt, w.end),
      ),
    );
  const reloads = [
    ...rl.map((r) => ({ at: r.at, amount: BigInt(r.amount) })),
    ...direct.flatMap((d) => (d.at && d.amount !== null ? [{ at: d.at, amount: BigInt(d.amount) }] : [])),
  ];
  return { micros: afterCarry(spentReloadFallback(balances, reloads), carry), method: 'spent_reload' };
}

/** SR-L6: the card's refund carry into window `w` from its feed rows of the earlier windows (0 before epoch 2). */
async function cardRefundCarry(cardId: string, w: EpochWindow, q: Tx): Promise<bigint> {
  const launch = launchOf();
  if (launch === null || w.epoch <= 1) return 0n;
  const rows = await q
    .select({
      at: cardTxns.at,
      amount: cardTxns.amount,
      currency: cardTxns.currency,
      mcc: cardTxns.mcc,
      status: cardTxns.status,
    })
    .from(cardTxns)
    .where(and(eq(cardTxns.cardId, cardId), gte(cardTxns.at, new Date(launch)), lt(cardTxns.at, w.start)));
  const feed = rows.map((t) => ({ ...t, amount: BigInt(t.amount), currency: t.currency.trim() }));
  return refundCarry(feed, w.epoch, launch, rewardSettings.excludedMccs);
}

/** R1/R2: an account's eligible spend over all its cards; 'spent_reload' when any card used the fallback. */
export async function eligibleSpend(
  accountId: string,
  w: EpochWindow,
  q: Tx = db,
): Promise<{ micros: bigint; method: SpendMethod }> {
  const list = await q.select({ id: cards.id }).from(cards).where(eq(cards.accountId, accountId));
  let micros = 0n;
  let method: SpendMethod = 'feed';
  for (const c of list) {
    const s = await cardSpend(c.id, w, q);
    micros += s.micros;
    if (s.method === 'spent_reload') method = 'spent_reload';
  }
  return { micros, method };
}
