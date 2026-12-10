import { and, eq, gte, lt } from 'drizzle-orm';
import { formatUnits } from 'viem';
import { db } from '../../db/client';
import {
  accountTransfers,
  cardPayments,
  cardPayOps,
  cards,
  cardTxns,
  reloadOrders,
  rewardLeaves,
} from '../../db/schema';
import { AppError } from '../../lib/errors';
import { invoiceMicros } from '../cards/pay';
import { DEADLINE_SEC } from '../reload/quote';
import { windowFor } from '../rewards/engine';

export const STATEMENT_KINDS = [
  'reload',
  'reload_fee',
  'refund',
  'card_txn',
  'card_reload',
  'card_refund',
  'reward_claim',
  'reward_hl',
  'pay_in',
  'pay_out',
  'fund_in',
  // issue fee step 11: a card issue or top-up paid from the account through Relay, its Relay fee and Hyvra fee
  'card_issue',
  'card_topup',
  'relay_fee',
  'card_pay_fee',
] as const;
export type StatementKind = (typeof STATEMENT_KINDS)[number];
export type StatementRow = {
  at: string;
  kind: StatementKind;
  amount: string;
  asset: string;
  ref: string;
  status: string;
};
/** A row with its signed integer amount in base units (the only form maths runs on). */
export type RawRow = Omit<StatementRow, 'amount'> & { raw: bigint; decimals: number };

/** R9: one statement covers at most 366 days and 50,000 rows. */
export const MAX_RANGE_DAYS = 366;
export const MAX_ROWS = 50_000;
const DAY_MS = 86_400_000;

const DECIMALS: Record<string, number> = { USDC: 6, HYPE: 18, kHYPE: 18 };
/** Base units of the asset; card currencies are micros (cards domain). */
export const decimalsOf = (asset: string) => DECIMALS[asset] ?? 6;

/** Integer base units -> decimal string, from bigint only (no floats). */
export const toDecimal = (raw: bigint, decimals: number) => formatUnits(raw, decimals);

export function assertRange(from: Date, to: Date): void {
  if (Number.isNaN(from.getTime()) || Number.isNaN(to.getTime()) || to <= from)
    throw new AppError('VALIDATION', 'The date range is not valid.');
  if (to.getTime() - from.getTime() > MAX_RANGE_DAYS * DAY_MS)
    throw new AppError('VALIDATION', `A statement covers at most ${MAX_RANGE_DAYS} days.`);
}

/** R8: time, then ref (stable for equal times). */
export function sortRows<T extends { at: string; ref: string }>(rows: T[]): T[] {
  return rows.sort((a, b) =>
    a.at < b.at ? -1 : a.at > b.at ? 1 : a.ref < b.ref ? -1 : a.ref > b.ref ? 1 : 0,
  );
}

/** R8: per-asset sum of the rows' signed integer amounts. */
export function totalsOf(rows: RawRow[]): Record<string, string> {
  const sum = new Map<string, { raw: bigint; decimals: number }>();
  for (const r of rows) {
    const s = sum.get(r.asset) ?? { raw: 0n, decimals: r.decimals };
    s.raw += r.raw;
    sum.set(r.asset, s);
  }
  return Object.fromEntries([...sum.entries()].map(([k, v]) => [k, toDecimal(v.raw, v.decimals)]));
}

export const publicRow = (r: RawRow): StatementRow => ({
  at: r.at,
  kind: r.kind,
  amount: toDecimal(r.raw, r.decimals),
  asset: r.asset,
  ref: r.ref,
  status: r.status,
});

const tooMany = () =>
  new AppError('VALIDATION', `A statement holds at most ${MAX_ROWS} rows. Choose a shorter range.`, 413);

function epochEnd(epoch: number): Date | null {
  try {
    return windowFor(epoch).end;
  } catch {
    return null; // LAUNCH_EPOCH_START not set: rewards cannot be dated yet
  }
}

/**
 * R8, R10: the account's rows in [from, to) from indexed tables only (reload_orders, card_txns, reward_leaves,
 * account_transfers), each with its chain or provider ref. `accountId` always comes from the session.
 */
export async function statementRows(accountId: string, from: Date, to: Date): Promise<RawRow[]> {
  assertRange(from, to);
  const rows: RawRow[] = [];
  const cap = MAX_ROWS + 1;
  const push = (r: RawRow) => {
    rows.push(r);
    if (rows.length > MAX_ROWS) throw tooMany();
  };

  // reloads: the order opened DEADLINE_SEC before its escrow deadline
  const lead = DEADLINE_SEC * 1000;
  const orders = await db
    .select()
    .from(reloadOrders)
    .where(
      and(
        eq(reloadOrders.accountId, accountId),
        gte(reloadOrders.deadline, new Date(from.getTime() + lead)),
        lt(reloadOrders.deadline, new Date(to.getTime() + lead)),
      ),
    )
    .limit(cap);
  for (const o of orders) {
    const at = new Date(o.deadline.getTime() - lead).toISOString();
    const amount = BigInt(o.amount);
    const fee = BigInt(o.fee);
    const tx = o.openedTx ?? '';
    push({
      at,
      kind: 'reload',
      raw: -amount,
      decimals: 6,
      asset: 'USDC',
      ref: `reload:${o.id}:${tx}`,
      status: o.status,
    });
    if (fee > 0n)
      push({
        at,
        kind: 'reload_fee',
        raw: -fee,
        decimals: 6,
        asset: 'USDC',
        ref: `reload_fee:${o.id}:${tx}`,
        status: o.status,
      });
    if (o.status === 'refunded')
      push({
        at: o.deadline.toISOString(),
        kind: 'refund',
        raw: amount + fee,
        decimals: 6,
        asset: 'USDC',
        ref: `refund:${o.id}:${o.settledTx ?? ''}`,
        status: 'refunded',
      });
  }

  const txns = await db
    .select({ t: cardTxns })
    .from(cardTxns)
    .innerJoin(cards, eq(cards.id, cardTxns.cardId))
    .where(and(eq(cards.accountId, accountId), gte(cardTxns.at, from), lt(cardTxns.at, to)))
    .limit(cap);
  for (const { t } of txns) {
    // BACKLOG 71.4: card_txns keeps the feed's sign (reconcile.ts, rewards/spend.ts): a purchase is negative, a credit
    // positive. A credit with no merchant category is a reload landing on the card; one with an MCC is a merchant refund.
    const amount = BigInt(t.amount);
    push({
      at: t.at.toISOString(),
      kind: amount < 0n ? 'card_txn' : t.mcc === null ? 'card_reload' : 'card_refund',
      raw: amount,
      decimals: 6,
      asset: t.currency,
      ref: `card:${t.id}`,
      status: t.status,
    });
  }

  const leaves = await db.select().from(rewardLeaves).where(eq(rewardLeaves.accountId, accountId)).limit(cap);
  for (const l of leaves) {
    const end = epochEnd(l.epoch);
    if (!end || end < from || end >= to) continue;
    const asset = l.route.split(':')[1] ?? 'USDC';
    push({
      at: end.toISOString(),
      kind: l.route === 'hypercore:USDC' ? 'reward_hl' : 'reward_claim',
      raw: BigInt(l.units),
      decimals: decimalsOf(asset),
      asset,
      ref: `reward:${l.epoch}:${l.route}${l.ref ? `:${l.ref}` : ''}`,
      status: l.status,
    });
  }

  // issue fee step 11: each direct card payment once, at its landed build: the izipay amount, the Relay fee and the
  // Hyvra fee. The same transaction's USDC sends are not listed again as plain sends.
  const direct = await db
    .select({ p: cardPayments, o: cardPayOps })
    .from(cardPayOps)
    .innerJoin(cardPayments, eq(cardPayments.id, cardPayOps.paymentId))
    .where(
      and(
        eq(cardPayments.accountId, accountId),
        eq(cardPayOps.result, 'landed'),
        gte(cardPayOps.createdAt, from),
        lt(cardPayOps.createdAt, to),
      ),
    )
    .limit(cap);
  const paidTx = new Set<string>();
  for (const { p, o } of direct) {
    const tx = (o.txHash ?? '').toLowerCase();
    if (tx) paidTx.add(tx);
    const at = o.createdAt.toISOString();
    const amountIn = BigInt(o.amountIn);
    const owed = invoiceMicros(p);
    const izipay = owed < amountIn ? owed : amountIn;
    const base = { at, decimals: 6, asset: 'USDC', status: p.status };
    push({
      ...base,
      kind: p.kind === 'issue' ? 'card_issue' : 'card_topup',
      raw: -izipay,
      ref: `card_pay:${p.id}:${tx}`,
    });
    if (amountIn > izipay)
      push({ ...base, kind: 'relay_fee', raw: -(amountIn - izipay), ref: `relay_fee:${p.id}:${tx}` });
    const fee = BigInt(o.fee);
    if (fee > 0n) push({ ...base, kind: 'card_pay_fee', raw: -fee, ref: `card_pay_fee:${p.id}:${tx}` });
  }

  const transfers = await db
    .select()
    .from(accountTransfers)
    .where(
      and(
        eq(accountTransfers.accountId, accountId),
        gte(accountTransfers.at, from),
        lt(accountTransfers.at, to),
      ),
    )
    .limit(cap);
  for (const x of transfers) {
    if (x.kind === 'pay_out' && paidTx.has(x.txHash.toLowerCase())) continue;
    push({
      at: x.at.toISOString(),
      kind: x.kind as StatementKind,
      raw: x.kind === 'pay_out' ? -BigInt(x.amount) : BigInt(x.amount),
      decimals: 6,
      asset: 'USDC',
      ref: `${x.txHash}:${x.logIndex}`,
      status: 'confirmed',
    });
  }

  return sortRows(rows);
}

export async function statement(
  accountId: string,
  from: Date,
  to: Date,
): Promise<{ rows: StatementRow[]; totals: Record<string, string> }> {
  const raw = await statementRows(accountId, from, to);
  return { rows: raw.map(publicRow), totals: totalsOf(raw) };
}
