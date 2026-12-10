import { and, asc, desc, eq, getTableColumns, gt, inArray, isNotNull } from 'drizzle-orm';
import { getAddress, type Hex, keccak256, toHex } from 'viem';
import { config } from '../../config';
import { db } from '../../db/client';
import { accounts, cardOperations, cards, reloadOrders, riskEvents } from '../../db/schema';
import { sendAlert } from '../../lib/alerts';
import { logger } from '../../lib/logger';
import { getRedis } from '../../lib/redis';
import { adapter, IZIPAY_MIN_TOPUP_MICROS, type ReloadState, type StoredInvoice } from '../cards/adapter';
import { supplierFeeOf } from '../cards/fees';
import { liveWritesBlocked, mockInProduction, sandboxInProduction } from '../cards/settings';
import { allowFill } from '../risk';
import { type Escrow, type EscrowOrder, escrow, FILLED, OPEN, REFUNDED } from './escrow';
import { PayError, payDeps, payerReady, payInvoice, payStateOf, SENT_PAY_STATES } from './invoicePay';
import { planForOrder } from './plan';

const invoiceKey = (providerRef: string) => `reload:invoice:${providerRef}`;
const SUPPLIER_BELOW_QUOTE = 'supplier_below_quote';
/** money re-review (5): a live izipay invoice answered without its fee lines; the on-card amount is unknown. */
const SUPPLIER_FEE_UNKNOWN = 'supplier_fee_unknown';

/**
 * BACKLOG 111: pays the top-up's izipay invoice through Relay from the settlement wallet, spending at most the order
 * amount (the USDC the fill releases to settlement). Any refusal skips: the order is never filled and refunds.
 */
async function payTopup(
  e: Escrow,
  orderId: bigint,
  invoice: StoredInvoice,
  order: EscrowOrder,
  opId: string,
) {
  // F3: a fresh chain time read; the pay window is checked here, again right before the send and before the deposit
  const now = await e.chainNow();
  const leftMs = Number(order.deadline - fillerDeps.stopBeforeSec - now) * 1000;
  // never start paying an invoice the order could refund under (a late payment would be a settlement loss); an invoice
  // already paid (or maybe paid) is only resumed, never refused: its op must stay visible to lateCreditPass (F1)
  if (!(await paymentSent(invoice.paymentId)) && order.deadline - now < fillerDeps.minPaySec)
    return skip(orderId, 'too_late_to_pay', opId);
  const canPay = async () => order.deadline - (await e.chainNow()) >= fillerDeps.minPaySec;
  try {
    await payInvoice(invoice, order.amount, { untilMs: payDeps.now() + Math.max(leftMs, 0), canPay });
    return null;
  } catch (err) {
    if (!(err instanceof PayError)) throw err;
    // F1: once the payment was sent the op is never skipped: keep polling izipay, then stay pending (late credit check)
    if (await paymentSent(invoice.paymentId)) {
      await setOp(opId, { status: 'pending', error: err.code });
      return null;
    }
    return skip(orderId, err.code, opId);
  }
}

/** F1: true once a Relay payment for this invoice reached the chain, or may have. */
async function paymentSent(paymentId: string): Promise<boolean> {
  const st = await payStateOf(paymentId);
  return st !== null && SENT_PAY_STATES.includes(st.status);
}

// The only path that spends settlement money (todo 11 "Filler sequence"). Every step re-reads the chain first, so a crash
// at any point resumes without a second supplier credit (same orderRef key) and without a second fill.

export type FillResult = 'filled' | 'not_credited' | 'too_late' | 'skipped';

export const fillerDeps = {
  minRemainingSec: BigInt(config.FILL_MIN_REMAINING_SEC),
  /**
   * F3: least escrow time left (fresh chain read) to send a Relay invoice payment, on a first or resumed attempt and
   * again before the deposit: Relay must deliver and izipay credit the card before the order can refund. No izipay
   * credit time has been measured yet (chain-facts F31/F33/F37), so this is sized generously: FILL_MIN_PAY_REMAINING_SEC,
   * 6 minutes by default.
   */
  minPaySec: BigInt(config.FILL_MIN_PAY_REMAINING_SEC),
  /** Stop polling the supplier this long before the deadline. */
  stopBeforeSec: 120n,
  /** Reload operations the late credit check reads per pass (a rotating window, see lateCreditPass). */
  lateCreditBatch: 100,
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

/**
 * The fill's kill switches (todo 16, R12): a frozen card or account, mock or a sandbox key in production (F4, F26), live
 * writes off, or a risk refusal. Checked before the first supplier call and again before a resumed invoice payment (F8). Null: go on.
 */
async function killSwitch(
  card: typeof cards.$inferSelect,
  acct: typeof accounts.$inferSelect,
  amount: bigint,
): Promise<string | null> {
  if (card.status === 'frozen' || acct.frozen) return 'frozen';
  if (mockInProduction()) return 'mock_in_production';
  // F4 + F26: a sandbox key is paid from fake balance while the escrow holds real USDC
  if (sandboxInProduction()) return 'sandbox_in_production';
  // R12: live writes off refuses before any supplier I/O
  if (liveWritesBlocked()) return 'live_writes_off';
  if (!(await fillerDeps.allowReload(card.accountId, amount))) return 'risk';
  return null;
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
  // F9: izipay offered less on the card than the quote showed; its invoice is never paid (the order refunds)
  if (op0?.status === 'skipped' && (op0.error === SUPPLIER_BELOW_QUOTE || op0.error === SUPPLIER_FEE_UNKNOWN))
    return 'skipped';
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
    const refused = await killSwitch(card, acct, order.amount);
    if (refused) return skip(orderId, refused, op.id);
    // BACKLOG 111: the settlement wallet must be able to pay the invoice through Relay (never the izipay balance)
    const ready = await payerReady(order.amount);
    if (!ready.ok) {
      await sendAlert('reload:payer', 'warning', 'filler cannot pay izipay invoices through Relay', {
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
    // rule 3: the plan the quote showed (top-up = amount less the Relay fee line); quote equals execution
    const plan = await planForOrder(orderId, order.account, order.amount);
    if (adapter().kind === 'izipay' && plan.topupMicros < IZIPAY_MIN_TOPUP_MICROS)
      return skip(orderId, 'topup_below_min', op.id);
    const res = await adapter().reloadCard(card.providerCardId, plan.topupMicros, orderRef);
    providerRef = res.providerRef;
    // BACKLOG 108, quote equals execution: izipay's fee lines must equal the ones the quote showed
    if (res.supplier) {
      const quoted = supplierFeeOf(plan.topupMicros);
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
      // F9, quote equals execution: less on the card than the quote showed is refused while the invoice is unpaid (the
      // top-up only happens once it is paid); the invoice is not stored, so no later pass can pay it. A top-up izipay
      // already credited is filled as before (refusing it would be a float loss), with the alert above.
      if (res.state === 'pending' && res.invoice && res.supplier.onCardMicros < quoted.onCardMicros) {
        await setOp(op.id, { providerTxnId: providerRef });
        return skip(orderId, SUPPLIER_BELOW_QUOTE, op.id);
      }
    } else if (adapter().kind === 'izipay' && res.state === 'pending' && res.invoice) {
      // money re-review (5): izipay documents the fee lines on every top-up; without them F9 cannot check the on-card
      // amount, so the invoice is never paid (not stored) and the order refunds at its deadline
      await sendAlert(
        'reload:supplier-fee-missing',
        'critical',
        'izipay top-up answer has no fee lines: not paid',
        {
          orderId: orderId.toString(),
        },
      );
      await setOp(op.id, { providerTxnId: providerRef });
      return skip(orderId, SUPPLIER_FEE_UNKNOWN, op.id);
    }
    state = res.state;
    await setOp(op.id, { providerTxnId: providerRef, status: state });
    if (state === 'pending' && res.invoice) {
      await getRedis().set(invoiceKey(providerRef), JSON.stringify(res.invoice), 'EX', 7 * 86_400);
      const refused = await payTopup(e, orderId, res.invoice, order, op.id);
      if (refused) return refused;
    }
  } else if (state !== 'credited') {
    state = await adapter().reloadStatus(providerRef);
    // a crash after the top-up request: pay (or keep waiting on) the same invoice, never a second one
    const raw = state === 'pending' ? await getRedis().get(invoiceKey(providerRef)) : null;
    if (raw) {
      const invoice = JSON.parse(raw) as StoredInvoice;
      // F8: an invoice not paid yet passes the kill switches again (they may have changed since the first pass)
      if (!(await payStateOf(invoice.paymentId))) {
        const stop = await killSwitch(card, acct, order.amount);
        if (stop) return skip(orderId, stop, op.id);
      }
      const refused = await payTopup(e, orderId, invoice, order, op.id);
      if (refused) return refused;
    }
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
const LATE_CREDIT_CURSOR = 'reload:latecredit:cursor';

export async function lateCreditPass(): Promise<{ losses: number }> {
  const e = fillerDeps.escrow();
  if (!e) return { losses: 0 };
  // money re-review (4): a window of LATE_CREDIT_BATCH rows above a stored cursor (by id), wrapping to the start once
  // a window comes back short, so rows that stay pending for good (F1: paid, outcome unknown) cannot hide a newer loss
  const redis = getRedis();
  const after = (await redis.get(LATE_CREDIT_CURSOR)) ?? '';
  const rows = await db
    .select(opCols)
    .from(cardOperations)
    .where(
      and(
        eq(cardOperations.kind, 'reload'),
        inArray(cardOperations.status, ['pending', 'credited']),
        after ? gt(cardOperations.id, after) : undefined,
      ),
    )
    .orderBy(asc(cardOperations.id))
    .limit(fillerDeps.lateCreditBatch);
  const lastRow = rows[rows.length - 1];
  if (rows.length < fillerDeps.lateCreditBatch || !lastRow) await redis.del(LATE_CREDIT_CURSOR);
  else await redis.set(LATE_CREDIT_CURSOR, lastRow.id);
  // F1: a skipped op whose invoice was nevertheless paid (an older build skipped after the send) is pending again
  const skipped = await db
    .select(opCols)
    .from(cardOperations)
    .where(
      and(
        eq(cardOperations.kind, 'reload'),
        eq(cardOperations.status, 'skipped'),
        isNotNull(cardOperations.providerTxnId),
        gt(cardOperations.updatedAt, new Date(Date.now() - 8 * 86_400_000)),
      ),
    )
    .orderBy(desc(cardOperations.updatedAt))
    .limit(fillerDeps.lateCreditBatch);
  for (const op of skipped) {
    try {
      const raw = op.providerTxnId ? await getRedis().get(invoiceKey(op.providerTxnId)) : null;
      if (!raw || !(await paymentSent((JSON.parse(raw) as StoredInvoice).paymentId))) continue;
      await setOp(op.id, { status: 'pending' });
      rows.push({ ...op, status: 'pending' });
    } catch (err) {
      logger.warn({ opId: op.id, err: (err as Error).message }, 'reload: skipped op payment check failed');
    }
  }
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
