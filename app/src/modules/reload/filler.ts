import { and, eq, getTableColumns, inArray } from 'drizzle-orm';
import { getAddress, type Hex, keccak256, toHex } from 'viem';
import { config } from '../../config';
import { db } from '../../db/client';
import { accounts, cardOperations, cards, reloadOrders, riskEvents } from '../../db/schema';
import { sendAlert } from '../../lib/alerts';
import { logger } from '../../lib/logger';
import { getRedis } from '../../lib/redis';
import { adapter, type ReloadState } from '../cards/adapter';
import { supplierFeeOf } from '../cards/fees';
import { liveWritesBlocked, mockInProduction } from '../cards/settings';
import { allowFill } from '../risk';
import { type Escrow, type EscrowOrder, escrow, FILLED, OPEN, REFUNDED } from './escrow';
import { FloatError, floatReady, payInvoice } from './float';

// The only path that spends float money (todo 11 "Filler sequence"). Every step re-reads the chain first, so a crash
// at any point resumes without a second supplier credit (same orderRef key) and without a second fill.

export type FillResult = 'filled' | 'not_credited' | 'too_late' | 'skipped';

export const fillerDeps = {
  minRemainingSec: BigInt(config.FILL_MIN_REMAINING_SEC),
  /** Stop polling the supplier this long before the deadline. */
  stopBeforeSec: 120n,
  pollMs: 2_000,
  sleep: (ms: number) => new Promise<void>((r) => setTimeout(r, ms)),
  /** Todo 16: a frozen account or a paused card program skips the fill, and the escrow refunds. */
  allowReload: async (accountId: string, _amountMicros: bigint): Promise<boolean> => allowFill(accountId),
  escrow: (): Escrow | null => escrow(),
  /** Orders per pass (KEEP-3). */
  maxPerPass: 50,
};

const opCols = getTableColumns(cardOperations);
type OpRow = typeof cardOperations.$inferSelect;

async function opFor(orderId: bigint): Promise<OpRow | undefined> {
  const [row] = await db
    .select(opCols)
    .from(cardOperations)
    .where(and(eq(cardOperations.kind, 'reload'), eq(cardOperations.reloadOrderId, orderId)))
    .limit(1);
  return row;
}

async function setOp(id: string, set: Partial<OpRow>): Promise<void> {
  await db
    .update(cardOperations)
    .set({ ...set, updatedAt: new Date() })
    .where(eq(cardOperations.id, id));
}

async function skip(orderId: bigint, reason: string, opId?: string): Promise<'skipped'> {
  logger.warn({ orderId: orderId.toString(), reason }, 'reload: skipped, the order refunds at its deadline');
  if (opId) await setOp(opId, { status: 'skipped', error: reason });
  return 'skipped';
}

async function floatLoss(order: EscrowOrder, orderId: bigint, op: OpRow, providerRef: string): Promise<void> {
  await db.insert(riskEvents).values({
    accountId: op.accountId,
    kind: 'float_loss',
    detail: { orderId: orderId.toString(), amount: order.amount.toString(), providerRef },
    action: 'alert',
  });
  await setOp(op.id, { status: 'float_loss' });
  await sendAlert(
    `reload:float-loss:${orderId}`,
    'critical',
    'supplier credited a reload after it refunded',
    {
      orderId: orderId.toString(),
      amount: order.amount.toString(),
    },
  );
}

/** R8: never with less than FILL_MIN_REMAINING_SEC left; R9: chain read before every step; R10: late credit. */
export async function fillOne(orderId: bigint): Promise<FillResult> {
  const e = fillerDeps.escrow();
  if (!e) return 'skipped';
  const lockKey = `reload:fill:lock:${orderId}`;
  const redis = getRedis();
  if ((await redis.set(lockKey, '1', 'EX', 1200, 'NX')) !== 'OK') return 'skipped';
  try {
    return await fillLocked(e, orderId);
  } finally {
    await redis.del(lockKey);
  }
}

async function fillLocked(e: Escrow, orderId: bigint): Promise<FillResult> {
  const order = await e.order(orderId);
  if (order.status === FILLED) return 'filled';
  if (order.status !== OPEN) return 'skipped';
  let now = await e.chainNow();
  const op0 = await opFor(orderId);
  // a credit already made (crash after reloadCard) skips the time gate: only the deadline matters for fill
  if (!op0?.providerTxnId && order.deadline - now < fillerDeps.minRemainingSec) return 'too_late';
  if (now >= order.deadline) return 'too_late';

  // card, account and risk (R11, KEEP-1: a bad order is skipped with a reason)
  const [card] = await db.select().from(cards).where(eq(cards.cardRef, order.cardRef));
  if (!card?.providerCardId) return skip(orderId, 'unknown_card');
  const [acct] = await db.select().from(accounts).where(eq(accounts.id, card.accountId));
  if (!acct || getAddress(acct.address) !== getAddress(order.account))
    return skip(orderId, 'card_owner_mismatch');
  let op = op0;
  if (!op) {
    [op] = await db
      .insert(cardOperations)
      .values({
        cardId: card.id,
        accountId: card.accountId,
        reloadOrderId: orderId,
        kind: 'reload',
        amount: order.amount.toString(),
        status: 'requested',
      })
      .returning();
  }
  if (!op) return 'skipped';
  if (!op.providerTxnId) {
    if (card.status === 'frozen' || acct.frozen) return skip(orderId, 'frozen', op.id);
    if (mockInProduction()) return skip(orderId, 'mock_in_production', op.id);
    // R12: live writes off refuses before any supplier I/O
    if (liveWritesBlocked()) return skip(orderId, 'live_writes_off', op.id);
    if (!(await fillerDeps.allowReload(card.accountId, order.amount))) return skip(orderId, 'risk', op.id);
    const ready = await floatReady(order.amount);
    if (!ready.ok) {
      await sendAlert('reload:float', 'warning', 'filler cannot pay reloads from the float', {
        reason: ready.reason,
      });
      return skip(orderId, ready.reason, op.id);
    }
  }

  // supplier credit, idempotent on orderRef
  let providerRef = op.providerTxnId;
  let state: ReloadState | 'unknown' = (op.status as ReloadState) ?? 'pending';
  if (!providerRef) {
    const orderRef = await e.orderRef(orderId);
    if (!orderRef) return 'skipped';
    const res = await adapter().reloadCard(card.providerCardId, order.amount, orderRef);
    providerRef = res.providerRef;
    // BACKLOG 108, quote equals execution: izipay's fee lines must equal the ones the quote showed
    if (res.supplier) {
      const quoted = supplierFeeOf(order.amount);
      if (
        res.supplier.feeBps !== quoted.feeBps ||
        res.supplier.feeMicros !== quoted.feeMicros ||
        res.supplier.networkFeeMicros !== quoted.networkFeeMicros ||
        res.supplier.onCardMicros !== quoted.onCardMicros
      )
        await sendAlert(
          'reload:supplier-fee-mismatch',
          'critical',
          'izipay top-up fee differs from the quote',
          {
            orderId: orderId.toString(),
            quotedOnCard: quoted.onCardMicros.toString(),
            gotOnCard: res.supplier.onCardMicros.toString(),
            quotedFeeBps: quoted.feeBps,
            gotFeeBps: res.supplier.feeBps,
          },
        );
    }
    state = res.state;
    await setOp(op.id, { providerTxnId: providerRef, status: state });
    if (state === 'pending' && res.invoice) {
      try {
        await payInvoice(res.invoice);
      } catch (err) {
        if (err instanceof FloatError) return skip(orderId, err.code, op.id);
        throw err;
      }
    }
  } else if (state !== 'credited') {
    state = await adapter().reloadStatus(providerRef);
  }

  // poll until credited or rejected, stopping at deadline - 120 s
  while (state === 'pending' || state === 'unknown') {
    if (now >= order.deadline - fillerDeps.stopBeforeSec) break;
    await fillerDeps.sleep(fillerDeps.pollMs);
    state = await adapter().reloadStatus(providerRef);
    now = await e.chainNow();
  }
  if (state !== 'credited') {
    await setOp(op.id, { status: state === 'rejected' ? 'rejected' : 'pending' });
    return 'not_credited';
  }
  await setOp(op.id, { status: 'credited' });

  // fill: the chain's status first (R9), then the deadline (R10)
  const fresh = await e.order(orderId);
  if (fresh.status === FILLED) {
    await setOp(op.id, { status: 'filled' });
    return 'filled';
  }
  if (fresh.status === REFUNDED || (await e.chainNow()) >= fresh.deadline) {
    if (fresh.status === REFUNDED) await floatLoss(fresh, orderId, op, providerRef);
    return 'too_late';
  }
  const providerRefHash: Hex = keccak256(toHex(providerRef));
  const tx = await e.fill(orderId, providerRefHash);
  if (tx.status === 'success') {
    logger.info(
      { orderId: orderId.toString(), amount: fresh.amount.toString(), hash: tx.hash },
      'reload: filled',
    );
    await setOp(op.id, { status: 'filled' });
    await db.update(reloadOrders).set({ providerRef }).where(eq(reloadOrders.id, orderId));
    return 'filled';
  }
  const after = await e.order(orderId);
  if (after.status === FILLED) {
    await setOp(op.id, { status: 'filled' });
    return 'filled';
  }
  if (after.status === REFUNDED) await floatLoss(after, orderId, op, providerRef);
  return 'not_credited';
}

/**
 * R10: an order the supplier credits AFTER it refunded is a float loss: recorded and alerted, nothing else touched
 * (never a claw-back from the user).
 */
export async function lateCreditPass(): Promise<{ losses: number }> {
  const e = fillerDeps.escrow();
  if (!e) return { losses: 0 };
  const rows = await db
    .select(opCols)
    .from(cardOperations)
    .where(and(eq(cardOperations.kind, 'reload'), inArray(cardOperations.status, ['pending', 'credited'])))
    .limit(100);
  let losses = 0;
  for (const op of rows) {
    try {
      if (op.reloadOrderId === null || !op.providerTxnId) continue;
      const order = await e.order(op.reloadOrderId);
      if (order.status !== REFUNDED) continue;
      const state = op.status === 'credited' ? 'credited' : await adapter().reloadStatus(op.providerTxnId);
      if (state === 'credited') {
        await floatLoss(order, op.reloadOrderId, op, op.providerTxnId);
        losses++;
      } else if (state === 'rejected') await setOp(op.id, { status: 'rejected' });
    } catch (err) {
      logger.warn({ opId: op.id, err: (err as Error).message }, 'reload: late credit check failed');
    }
  }
  return { losses };
}

const LAST_SEEN = 'reload:filler:last-seen';

/** Orders to try: the index's open rows, unfinished operations, and a direct escrow scan above the last seen id. */
export async function candidateIds(e: Escrow): Promise<bigint[]> {
  const ids = new Set<bigint>();
  const open = await db
    .select({ id: reloadOrders.id })
    .from(reloadOrders)
    .where(eq(reloadOrders.status, 'open'))
    .limit(fillerDeps.maxPerPass);
  for (const r of open) ids.add(r.id);
  const ops = await db
    .select({ id: cardOperations.reloadOrderId })
    .from(cardOperations)
    .where(and(eq(cardOperations.kind, 'reload'), inArray(cardOperations.status, ['requested', 'credited'])))
    .limit(fillerDeps.maxPerPass);
  for (const r of ops) if (r.id !== null) ids.add(r.id);
  // R9 of todo 10: never depend on the index alone
  const redis = getRedis();
  const last = BigInt((await redis.get(LAST_SEEN)) ?? '0');
  const next = await e.nextId();
  let top = last;
  for (let id = last + 1n; id < next && ids.size < fillerDeps.maxPerPass * 2; id++) {
    ids.add(id);
    top = id;
  }
  if (top > last) await redis.set(LAST_SEEN, top.toString());
  return [...ids].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}

/** One pass: KEEP-1, each order is isolated; an error is a skip with a reason and the pass continues (R11). */
export async function fillPass(): Promise<{ filled: number; skipped: number }> {
  const e = fillerDeps.escrow();
  if (!e) return { filled: 0, skipped: 0 };
  const ids = await candidateIds(e);
  let filled = 0;
  let skipped = 0;
  for (let i = 0; i < ids.length; i += 10) {
    const chunk = ids.slice(i, i + 10);
    const results = await Promise.allSettled(chunk.map((id) => fillOne(id)));
    results.forEach((r, j) => {
      if (r.status === 'fulfilled' && r.value === 'filled') filled++;
      else {
        skipped++;
        if (r.status === 'rejected')
          logger.warn(
            { orderId: chunk[j]?.toString(), err: (r.reason as Error).message },
            'reload: fill failed',
          );
      }
    });
  }
  await lateCreditPass();
  return { filled, skipped };
}
