import { randomUUID } from 'node:crypto';
import { and, eq, inArray, sql } from 'drizzle-orm';
import { db } from '../../db/client';
import { accounts, CARD_PAYMENT_OPEN, cardPayments } from '../../db/schema';
import type { Db } from '../../db/types';
import { sendAlert } from '../../lib/alerts';
import { AppError } from '../../lib/errors';
import { getRedis } from '../../lib/redis';
import { INVOICE_DEST, invoiceUnits } from '../relay/client';
import { requireEscrow } from '../reload/escrow';
import { topupRelayFee } from '../reload/plan';
import { feeOf } from '../reload/quote';
import { allowReload } from '../risk';
import { checkVelocity } from '../risk/velocity';
import { adapter, BalanceFundedError, IZIPAY_MIN_TOPUP_MICROS, topupInvoiceNetwork } from './adapter';
import { supplierFeeOf } from './fees';
import { cardOf, issueDeps, REVIEW_MESSAGE } from './service';
import {
  assertWritesAllowed,
  cardSettings,
  FROZEN_MESSAGE,
  izipaySandbox,
  mockInProduction,
  sandboxInProduction,
  unavailable,
} from './settings';

// Issue fee design 4: a manual top-up is paid by the user's own account through Relay, straight to the izipay invoice,
// plus the Hyvra fee to FeeSplitter in the same operation. No escrow order, no settlement key.

export const MIN_TOPUP_MESSAGE = 'The smallest top-up is 5 USD. The Relay and Hyvra fees are added on top.';
export const TOPUP_PENDING_MESSAGE = 'Your previous card payment is still pending.';
const CENT = 10_000n;

const usd = (micros: bigint) => {
  const whole = micros / 1_000_000n;
  const frac = (micros % 1_000_000n).toString().padStart(6, '0').replace(/0+$/, '');
  return frac ? `${whole}.${frac}` : whole.toString();
};

/**
 * Hyvra fee credit (design 4): fee paid on all of the account's top-up rows, minus fee due on rows that are
 * deposited, processing, review or done. Never below zero. A refunded payment's fee is credited, never paid twice.
 */
export async function feeCreditOf(accountId: string, tx: Db = db): Promise<bigint> {
  const [r] = await tx
    .select({
      paid: sql<string>`coalesce(sum(${cardPayments.feePaid}), 0)`,
      due: sql<string>`coalesce(sum(${cardPayments.feeDue}) filter (where ${cardPayments.status} in ('deposited', 'processing', 'review', 'done')), 0)`,
    })
    .from(cardPayments)
    .where(and(eq(cardPayments.accountId, accountId), eq(cardPayments.kind, 'topup')));
  const credit = BigInt(r?.paid ?? '0') - BigInt(r?.due ?? '0');
  return credit > 0n ? credit : 0n;
}

/** The Hyvra fee due on a top-up of `amountMicros` at the escrow's rate (0 with CARD_DIRECT_FEE_ENABLED off). */
async function hyvraFee(amountMicros: bigint): Promise<{ bps: number; due: bigint }> {
  if (!cardSettings.directFeeEnabled) return { bps: 0, due: 0n };
  const bps = await requireEscrow().feeBps();
  return { bps, due: feeOf(amountMicros, bps) };
}

/** The most Relay may take on top of a top-up of A: RELAY_TOPUP_MAX_FEE_MICROS plus RELAY_TOPUP_MAX_FEE_BPS of A. */
export const relayTopupCap = (amountMicros: bigint): bigint =>
  cardSettings.relayTopupMaxFeeMicros +
  (amountMicros * BigInt(cardSettings.relayTopupMaxFeeBps) + 9_999n) / 10_000n;

/** A live top-up is paid by the account through Relay (not mock, not the izipay sandbox). */
const pays = () => cardSettings.mode === 'live' && !izipaySandbox();

export type TopupQuote = {
  amount: string;
  onCard: string;
  izipayFeeBps: number;
  izipayFee: string;
  networkFee: string;
  hyvraFeeBps: number;
  /** The fee to pay on this top-up (fee due less any credit). */
  hyvraFee: string;
  feeCredit: string;
  relayFee: string;
  total: string;
  /** The most the total may reach (card.topup input). */
  maxTotal: string;
};

async function issuedCard(accountId: string) {
  const card = await cardOf(accountId);
  if (!card?.providerCardId) throw new AppError('NOT_FOUND', 'You do not have a card yet.', 404);
  if (card.status === 'frozen') throw new AppError('CONFLICT', `${FROZEN_MESSAGE}.`, 409);
  if (card.status !== 'issued') throw new AppError('CONFLICT', 'Your card is not ready yet.', 409);
  return card;
}

async function addressOf(accountId: string): Promise<string> {
  const [a] = await db
    .select({ address: accounts.address, frozen: accounts.frozen })
    .from(accounts)
    .where(eq(accounts.id, accountId));
  if (!a) throw new AppError('NOT_FOUND', 'Account not found.', 404);
  if (a.frozen) throw new AppError('FORBIDDEN', 'Reloads are paused for this account.', 403);
  return a.address;
}

/** Amount rules shared by the quote and the top-up: whole cents, at least izipay's 5 USD, at most the per-reload cap. */
async function checkAmount(amountMicros: bigint): Promise<void> {
  if (amountMicros <= 0n || amountMicros % CENT !== 0n)
    throw new AppError('VALIDATION', 'Enter an amount in whole cents.');
  // F29: the smallest amount named is the real one: A is what izipay charges, the fees come on top
  if (amountMicros < IZIPAY_MIN_TOPUP_MICROS) throw new AppError('VALIDATION', MIN_TOPUP_MESSAGE);
  const lim = await requireEscrow().limits();
  if (amountMicros > lim.maxPerReload)
    throw new AppError('VALIDATION', `The most per top-up is ${usd(lim.maxPerReload)} USD.`);
  if (supplierFeeOf(amountMicros).onCardMicros <= 0n)
    throw new AppError('VALIDATION', 'This amount does not cover the card top-up fees.');
}

const velocityError = (reason: string, left: bigint) =>
  reason === 'velocity_day'
    ? new AppError('VALIDATION', `You can top up ${usd(left)} USD more today.`, 400, {
        leftMicros: left.toString(),
      })
    : new AppError(
        'NO_CAPACITY',
        `Top-ups are near today's limit: ${usd(left)} USD left for everyone.`,
        503,
        {
          leftMicros: left.toString(),
        },
      );

/** card.topupQuote (design 4 step 1). Every line is a number the build and izipay are later held to. */
export async function quoteTopup(accountId: string, amountMicros: bigint): Promise<TopupQuote> {
  await issuedCard(accountId);
  const address = await addressOf(accountId);
  await checkAmount(amountMicros);
  const v = await checkVelocity(accountId, amountMicros);
  if (!v.ok) throw velocityError(v.reason, v.left);
  const supplier = supplierFeeOf(amountMicros);
  const fee = await hyvraFee(amountMicros);
  const credit = fee.due > 0n ? await feeCreditOf(accountId) : 0n;
  const toPay = fee.due > credit ? fee.due - credit : 0n;
  let relayFee = 0n;
  if (pays()) {
    relayFee = await topupRelayFee(address, amountMicros);
    if (relayFee > relayTopupCap(amountMicros)) throw unavailable();
  }
  const maxIn = pays()
    ? amountMicros +
      (relayFee + cardSettings.relayHeadroomMicros < relayTopupCap(amountMicros)
        ? relayFee + cardSettings.relayHeadroomMicros
        : relayTopupCap(amountMicros))
    : amountMicros;
  return {
    amount: amountMicros.toString(),
    onCard: supplier.onCardMicros.toString(),
    izipayFeeBps: supplier.feeBps,
    izipayFee: supplier.feeMicros.toString(),
    networkFee: supplier.networkFeeMicros.toString(),
    hyvraFeeBps: fee.bps,
    hyvraFee: toPay.toString(),
    feeCredit: (fee.due - toPay).toString(),
    relayFee: relayFee.toString(),
    total: (amountMicros + relayFee + toPay).toString(),
    maxTotal: (maxIn + toPay).toString(),
  };
}

export type TopupAnswer = {
  status: 'pending_payment' | 'processing' | 'done';
  /** card_payments row id (card.payBuild input). */
  paymentId: string;
  amount: string;
  onCard: string;
  hyvraFee: string;
  maxTotal: string;
  invoiceExpiresAt: string;
};

/** `hyvraFee`: the fee to pay on this top-up (the row keeps the gross fee due; the credit is taken off once, at build). */
const answerOf = (r: typeof cardPayments.$inferSelect, hyvraFee: bigint = BigInt(r.feeDue)): TopupAnswer => ({
  status: r.status === 'invoiced' ? 'pending_payment' : r.status === 'done' ? 'done' : 'processing',
  paymentId: r.id,
  amount: r.amount.toString(),
  onCard: (r.onCardAmount ?? 0n).toString(),
  hyvraFee: hyvraFee.toString(),
  maxTotal: (r.maxTotal ?? 0n).toString(),
  invoiceExpiresAt: r.invoiceExpiresAt.toISOString(),
});

const RELEASE_OWN_LOCK =
  "if redis.call('get', KEYS[1]) == ARGV[1] then return redis.call('del', KEYS[1]) end return 0";
/** The izipay key of a top-up is recorded before the call, so a lost answer is replayed, not doubled. */
const attemptKey = (cardId: string) => `cards:topup:attempt:${cardId}`;

/** F9 and step 5: refusals after izipay answered, before anything is payable. Nothing is written as payable. */
async function refuseTopup(accountId: string, cardId: string, why: string): Promise<AppError> {
  await sendAlert('card_pay:topup_refused', 'critical', `card_pay:topup_refused: ${why}`, {
    accountId,
    cardId,
  });
  return new AppError(
    'UPSTREAM_UNAVAILABLE',
    'Card top-ups are unavailable right now. Please try again later.',
    503,
  );
}

/**
 * card.topup (design 4 step 2). Under a per-account lock, before izipay is called: own issued card, writes allowed,
 * the reload risk gate (day caps count direct top-ups), one open top-up per card, and a USDC balance of at least the
 * most the user agreed to pay. Then izipay opens the Tron invoice the account pays itself (card.payBuild).
 */
export async function requestTopup(
  accountId: string,
  amountMicros: bigint,
  maxTotalMicros: bigint,
  ctx: { ipCountry: string | null } = { ipCountry: null },
): Promise<TopupAnswer> {
  const card = await issuedCard(accountId);
  const address = await addressOf(accountId);
  assertWritesAllowed();
  if (mockInProduction() || sandboxInProduction()) throw unavailable();
  await checkAmount(amountMicros);
  const lock = `cards:topup:${accountId}`;
  const token = randomUUID();
  if ((await getRedis().set(lock, token, 'EX', 120, 'NX')) !== 'OK')
    throw new AppError('CONFLICT', TOPUP_PENDING_MESSAGE, 409);
  try {
    const [open] = await db
      .select({ id: cardPayments.id })
      .from(cardPayments)
      .where(
        and(
          eq(cardPayments.cardId, card.id),
          eq(cardPayments.kind, 'topup'),
          inArray(cardPayments.status, [...CARD_PAYMENT_OPEN]),
        ),
      );
    if (open) throw new AppError('CONFLICT', TOPUP_PENDING_MESSAGE, 409);
    const risk = await allowReload(accountId, amountMicros, ctx);
    if (!risk.ok) {
      if (risk.reason === 'velocity_day' || risk.reason === 'velocity_global')
        throw velocityError(risk.reason, risk.leftMicros ?? 0n);
      if (risk.reason === 'program_paused')
        throw new AppError('UPSTREAM_UNAVAILABLE', 'Reloads are paused. Please try again later.', 503);
      if (risk.reason === 'screening_unavailable')
        throw new AppError(
          'UPSTREAM_UNAVAILABLE',
          'We could not finish a safety check. Please try again in a minute.',
          503,
        );
      throw new AppError('FORBIDDEN', 'Reloads are paused for this account.', 403);
    }
    const fee = await hyvraFee(amountMicros);
    const credit = fee.due > 0n ? await feeCreditOf(accountId) : 0n;
    const toPay = fee.due > credit ? fee.due - credit : 0n;
    const ceiling = amountMicros + (pays() ? relayTopupCap(amountMicros) : 0n) + toPay;
    if (maxTotalMicros < amountMicros + toPay)
      throw new AppError('VALIDATION', 'The price changed. Get a new quote.');
    const maxTotal = maxTotalMicros < ceiling ? maxTotalMicros : ceiling;
    if (pays()) {
      const held = await issueDeps.usdcBalance(address);
      if (held < maxTotal)
        throw new AppError(
          'INSUFFICIENT_BALANCE',
          `You need ${usd(maxTotal)} USDC in your account for this top-up.`,
          400,
        );
    }
    // recorded before the izipay call: a lost answer for the same amount is replayed under the same key
    const redis = getRedis();
    const prev = await redis.get(attemptKey(card.id));
    const parsed = prev ? (JSON.parse(prev) as { key: string; amount: string }) : null;
    const key =
      parsed && parsed.amount === amountMicros.toString() ? parsed.key : `topup:${card.id}:${randomUUID()}`;
    await redis.set(
      attemptKey(card.id),
      JSON.stringify({ key, amount: amountMicros.toString() }),
      'EX',
      3600,
    );
    const quoted = supplierFeeOf(amountMicros);
    let res: Awaited<ReturnType<ReturnType<typeof adapter>['reloadCard']>>;
    try {
      res = await adapter().reloadCard(card.providerCardId as string, amountMicros, key);
    } catch (err) {
      if (err instanceof BalanceFundedError)
        throw await topupToReview(accountId, card.id, key, amountMicros, err.providerRef);
      throw err;
    }
    const network = topupInvoiceNetwork();
    const base = {
      accountId,
      cardId: card.id,
      kind: 'topup',
      amount: amountMicros.toString(),
      onCardAmount: quoted.onCardMicros.toString(),
      // the gross fee due: feeCreditOf counts it as used once the row settles, and the build takes the credit off once
      feeDue: fee.due.toString(),
      network,
      izipayCardId: card.providerCardId,
      izipayTopupId: res.providerRef,
      maxTotal: maxTotal.toString(),
      createdAt: new Date(issueDeps.now()),
    };
    if (!pays()) {
      // mock and the sandbox: no invoice, nothing to pay; the job follows izipay to done
      const now = new Date(issueDeps.now());
      const status = res.state === 'credited' ? 'done' : res.state === 'rejected' ? 'review' : 'processing';
      const [row] = await db
        .insert(cardPayments)
        .values({
          ...base,
          feeDue: '0',
          status,
          paymentId: `direct:${res.providerRef}`,
          payAddress: '',
          payAmount: '0',
          invoiceExpiresAt: now,
          ...(status === 'done' ? { doneAt: now } : {}),
        })
        .returning();
      await redis.del(attemptKey(card.id));
      return answerOf(row as typeof cardPayments.$inferSelect);
    }
    const inv = res.invoice;
    if (!inv || res.state !== 'pending')
      throw await topupToReview(accountId, card.id, key, amountMicros, res.providerRef);
    // F9: izipay's own lines must put at least the quoted amount on the card, and invoice no more than A
    if (!res.supplier) throw await refuseTopup(accountId, card.id, 'izipay answered no fee lines');
    if (res.supplier.onCardMicros < quoted.onCardMicros)
      throw await refuseTopup(accountId, card.id, 'izipay puts less on the card than the quote');
    let units: bigint;
    try {
      units = invoiceUnits(inv.payAmount, inv.network);
    } catch {
      throw await refuseTopup(accountId, card.id, 'invoice amount unreadable');
    }
    const scale = 10n ** BigInt(INVOICE_DEST[inv.network].decimals - 6);
    if (inv.network !== network || units > amountMicros * scale)
      throw await refuseTopup(accountId, card.id, 'invoice above the top-up amount');
    if (!inv.expiresAt || !Number.isFinite(Date.parse(inv.expiresAt)))
      throw await refuseTopup(accountId, card.id, 'invoice has no expiry');
    await db
      .insert(cardPayments)
      .values({
        ...base,
        status: 'invoiced',
        paymentId: inv.paymentId,
        payAddress: inv.payAddress,
        payAmount: inv.payAmount,
        invoiceExpiresAt: new Date(inv.expiresAt),
      })
      .onConflictDoNothing();
    const [row] = await db.select().from(cardPayments).where(eq(cardPayments.paymentId, inv.paymentId));
    if (!row || row.accountId !== accountId || row.kind !== 'topup')
      throw new AppError('INTERNAL', 'card payment row missing after top-up', 500);
    await redis.del(attemptKey(card.id));
    return answerOf(row, toPay);
  } finally {
    await getRedis().eval(RELEASE_OWN_LOCK, 1, lock, token);
  }
}

/** Step 5 for top-ups: an answer paid from the izipay balance (or with no invoice) is a `review` row and an alert. */
async function topupToReview(
  accountId: string,
  cardId: string,
  key: string,
  amountMicros: bigint,
  providerRef: string | null,
): Promise<AppError> {
  const now = new Date(issueDeps.now());
  const [row] = await db
    .insert(cardPayments)
    .values({
      accountId,
      cardId,
      kind: 'topup',
      status: 'review',
      amount: amountMicros.toString(),
      network: topupInvoiceNetwork(),
      izipayTopupId: providerRef,
      paymentId: `review:${key}`,
      payAddress: '',
      payAmount: '0',
      invoiceExpiresAt: now,
      error: 'funded_from_balance',
      createdAt: now,
    })
    .onConflictDoNothing()
    .returning({ id: cardPayments.id });
  await getRedis().del(attemptKey(cardId));
  await sendAlert(
    'card_pay:funded_from_balance',
    'critical',
    'card_pay:funded_from_balance: izipay answered a top-up as paid without our invoice; payment in review',
    { accountId, paymentRow: row?.id ?? null },
  );
  const support = row?.id ? ` Support id ${row.id.slice(0, 8)}` : '';
  return new AppError('UPSTREAM_UNAVAILABLE', `${REVIEW_MESSAGE}${support}`, 503);
}

/** card.payment: a payment row's state for the site's status polling (own rows only). */
export async function paymentStatus(
  accountId: string,
  paymentId: string,
): Promise<{ status: string; kind: string; invoiceExpiresAt: string; supportId: string | null }> {
  const [r] = await db.select().from(cardPayments).where(eq(cardPayments.id, paymentId));
  if (!r || r.accountId !== accountId) throw new AppError('NOT_FOUND', 'Payment not found.', 404);
  return {
    status: r.status,
    kind: r.kind,
    invoiceExpiresAt: r.invoiceExpiresAt.toISOString(),
    supportId: r.status === 'review' ? r.id.slice(0, 8) : null,
  };
}
