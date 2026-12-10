import { randomUUID } from 'node:crypto';
import { and, eq, inArray } from 'drizzle-orm';
import { getAddress, zeroAddress } from 'viem';
import { db } from '../../db/client';
import { accounts, CARD_PAYMENT_OPEN, cardEmails, cardPayments, cards, cardTypes, kv } from '../../db/schema';
import { sendAlert } from '../../lib/alerts';
import { AppError } from '../../lib/errors';
import { logger } from '../../lib/logger';
import { getRedis } from '../../lib/redis';
import { escrow } from '../reload/escrow';
import { PayError, type PayState, payDeps, payerReady, payInvoice, payStateKey } from '../reload/invoicePay';
import { allowCardOrder } from '../risk';
import { APPLEPAY_TYPE, adapter, BalanceFundedError, type CardCodes, type CardDetails } from './adapter';
import { sha256 } from './domain';
import { assertPoolMatches, PAUSED_MESSAGE, pickEmailSlot, poolEntry, recordCardEmail } from './emails';
import { ProviderError } from './provider';
import {
  assertWritesAllowed,
  cardRefOf,
  cardSettings,
  FROZEN_MESSAGE,
  izipaySandbox,
  providerScope,
  sandboxInProduction,
  unavailable,
} from './settings';

export type CardRow = typeof cards.$inferSelect;
export type CardView = {
  id: string;
  last4: string | null;
  status: string;
  cardRef: string | null;
  /** izipay card_type issued (null for older cards). */
  cardType: string | null;
  /** Shown when reloads are paused (R15), or once when a chosen card type was refused and the default was issued. */
  notice: string | null;
};

export const FALLBACK_MESSAGE =
  'Apple Pay cards are not available right now, so we issued a Mastercard online card instead.';

export const viewOf = (c: CardRow, cardType: string | null = null): CardView => ({
  id: c.id,
  last4: c.last4,
  status: c.status,
  cardRef: c.cardRef,
  cardType,
  notice: c.status === 'frozen' ? FROZEN_MESSAGE : null,
});

/** Card types a user may pick (IZIPAY_CARD_TYPES) and the default. */
export const cardTypeOptions = () => ({
  types: [...cardSettings.cardTypes],
  defaultType: cardSettings.cardType,
});

export async function cardOf(accountId: string): Promise<CardRow | undefined> {
  const [row] = await db.select().from(cards).where(eq(cards.accountId, accountId)).limit(1);
  return row;
}

async function cardTypeOf(cardId: string): Promise<string | null> {
  const [row] = await db.select().from(cardTypes).where(eq(cardTypes.cardId, cardId)).limit(1);
  return row?.cardType ?? null;
}

async function requireCard(accountId: string): Promise<CardRow> {
  const row = await cardOf(accountId);
  if (!row?.providerCardId) throw new AppError('NOT_FOUND', 'You do not have a card yet.');
  return row;
}

/**
 * F5 + F22 + F6 (move2 review): the account's current issue attempt, kept in the kv table (no migration). It is
 * written before the supplier call and before paying, so a retry replays the same card whatever type is picked. Each attempt has
 * its own deterministic izipay key; attempt 0 keeps the original key so cards issued before this change replay.
 */
export type IssueAttempt = {
  attempt: number;
  /** izipay X-Idempotency-Key and client_card_ref of this attempt (the fallback type's own key after a fallback). */
  key: string;
  /** Type asked for under `key`; a retry reuses it whatever type the user picks next (F6). */
  cardType: string;
  fellBack: boolean;
  providerCardId: string | null;
  paymentId: string | null;
  expiresAt: string | null;
  /** Issue fee design 8: team email slot, recorded before the izipay call so a replay sends the same email. */
  emailSlot?: number | null;
};
export const issueAttemptKey = (accountId: string) => `cards:issue:${providerScope()}:${accountId}`;

/** attempt 0: sha256("hyvra.card.create:<scope>:<account>"), the pre-review key; later attempts add ":attempt:<n>". */
export function issueKey(accountId: string, attempt: number, fallbackType?: string): string {
  const base = `hyvra.card.create:${providerScope()}:${accountId}${attempt > 0 ? `:attempt:${attempt}` : ''}`;
  return sha256(fallbackType ? `${base}:${fallbackType}` : base).slice(0, 48);
}

async function readIssueAttempt(accountId: string): Promise<IssueAttempt | null> {
  const [row] = await db
    .select()
    .from(kv)
    .where(eq(kv.key, issueAttemptKey(accountId)));
  return (row?.value as IssueAttempt | undefined) ?? null;
}

async function writeIssueAttempt(
  accountId: string,
  a: IssueAttempt,
  q: Pick<typeof db, 'insert'> = db,
): Promise<void> {
  await q
    .insert(kv)
    .values({ key: issueAttemptKey(accountId), value: a })
    .onConflictDoUpdate({ target: kv.key, set: { value: a, updatedAt: new Date() } });
}

async function payStateOf(paymentId: string): Promise<PayState | null> {
  const [row] = await db
    .select()
    .from(kv)
    .where(eq(kv.key, payStateKey(paymentId)));
  return (row?.value as PayState | undefined) ?? null;
}

/**
 * Nothing was or can be delivered for this attempt's invoice: Relay refunded it, the payment failed with no deposit
 * sent, or it expired with no payment started. A 'sending' row (outcome unknown) is never dead: ops reconcile it.
 * money re-review (2): a Relay 'failure' reported AFTER the deposit went out (txs recorded) is dead only once Relay
 * reports the refund; until then the first deposit's USDC may still sit at Relay and settlement is not paid again.
 */
async function attemptIsDead(a: IssueAttempt): Promise<boolean> {
  if (!a.paymentId) return false;
  const st = await payStateOf(a.paymentId);
  if (st?.status === 'failure' && st.txs?.length)
    return (await payDeps.status(st.requestId).catch(() => null)) === 'refund';
  if (st) return st.status === 'refund' || st.status === 'failure';
  const expires = a.expiresAt ? Date.parse(a.expiresAt) : Number.NaN;
  return Number.isFinite(expires) && expires - payDeps.now() < payDeps.minInvoiceLeftMs;
}

/**
 * F7 (move2 review): takes one issue from today's (UTC) settlement-paid count and `costMicros` from its USDC budget,
 * atomically (row lock on the day's kv row). Refuses above either cap with one ops alert per day.
 */
async function reserveIssueBudget(costMicros: bigint): Promise<boolean> {
  const day = new Date(payDeps.now()).toISOString().slice(0, 10);
  const key = `cards:issue:budget:${day}`;
  const ok = await db.transaction(async (tx) => {
    await tx
      .insert(kv)
      .values({ key, value: { count: 0, micros: '0' } })
      .onConflictDoNothing();
    const [row] = await tx.select().from(kv).where(eq(kv.key, key)).for('update');
    const used = (row?.value ?? {}) as { count?: number; micros?: string };
    const count = (used.count ?? 0) + 1;
    const micros = BigInt(used.micros ?? '0') + costMicros;
    if (count > cardSettings.issueDailyMax || micros > cardSettings.issueDailyBudgetMicros) return false;
    await tx
      .update(kv)
      .set({ value: { count, micros: micros.toString() }, updatedAt: new Date() })
      .where(eq(kv.key, key));
    return true;
  });
  if (!ok)
    await sendAlert(
      `cards:issue:budget:${day}`,
      'critical',
      'card issue daily cap reached: new cards refused',
      {
        day,
        max: cardSettings.issueDailyMax,
        budgetMicros: cardSettings.issueDailyBudgetMicros.toString(),
      },
    );
  return ok;
}

/**
 * F30 (move2 review): the card.create lock lasts as long as the request that holds it (worst case about 330 s: two
 * supplier calls, two 120 s receipt waits, the 45 s Relay wait). money re-review (3): it is a short TTL renewed every
 * quarter of it while the request runs, so a crashed API frees it within `ttlMs` (not 10 minutes of 409s). Released
 * and renewed by compare-and-set so a slow request never drops or extends a newer holder's lock.
 */
export const createLockSettings = { ttlMs: 60_000 };
const RELEASE_OWN_LOCK =
  "if redis.call('get', KEYS[1]) == ARGV[1] then return redis.call('del', KEYS[1]) end return 0";
const RENEW_OWN_LOCK =
  "if redis.call('get', KEYS[1]) == ARGV[1] then return redis.call('pexpire', KEYS[1], ARGV[2]) end return 0";
/** A 'sending' pay row younger than this (two 120 s receipt waits plus a minute) is a payment still in progress. */
const SENDING_YOUNG_MS = 2 * 120_000 + 60_000;
const beingCreated = () =>
  new AppError('CONFLICT', 'Your card is being created. Try again in a moment.', 409);

export const REVIEW_MESSAGE = 'We are checking the outcome of this payment. Do not make another payment.';

/**
 * Issue fee step 5: an izipay answer that was paid from the izipay balance (or paid with no invoice we stored) puts the
 * issue in `review` with a critical alert. The row holds the account (one open issue), so nothing is asked of izipay
 * again until a person closes it (scripts/card-pay-resolve.ts). The user paid nothing.
 */
async function issueToReview(
  accountId: string,
  rec: IssueAttempt,
  providerCardId: string | null,
  why: 'funded_from_balance' | 'paid_without_invoice',
): Promise<AppError> {
  const [row] = await db
    .insert(cardPayments)
    .values({
      accountId,
      kind: 'issue',
      status: 'review',
      amount: cardSettings.issueFeeMicros.toString(),
      network: 'bsc',
      izipayCardId: providerCardId,
      paymentId: `review:${rec.key}`,
      payAddress: '',
      payAmount: '0',
      invoiceExpiresAt: new Date(payDeps.now()),
      emailSlot: rec.emailSlot ?? null,
      error: why,
    })
    .onConflictDoNothing()
    .returning({ id: cardPayments.id });
  await sendAlert(
    'card_pay:funded_from_balance',
    'critical',
    'card_pay:funded_from_balance: izipay answered a card issue as paid without our invoice; payment in review',
    { accountId, paymentRow: row?.id ?? null, why },
  );
  const support = row?.id ? ` Support id ${row.id.slice(0, 8)}` : '';
  return new AppError('UPSTREAM_UNAVAILABLE', `${REVIEW_MESSAGE}${support}`, 503);
}

/** Live izipay (sandbox included) sends a team email; mock uses the pool only when one is configured. */
const usesEmailPool = () => cardSettings.mode === 'live' || cardSettings.cardholderEmails.length > 0;

/** One card per account at launch (R16): a second create returns the existing card. */
export async function createCard(
  accountId: string,
  ctx: { ipCountry: string | null } = { ipCountry: null },
  cardType?: string,
): Promise<CardView> {
  const existing = await cardOf(accountId);
  if (existing) return viewOf(existing, await cardTypeOf(existing.id));
  const chosen = cardType ?? cardSettings.cardType;
  if (!cardSettings.cardTypes.includes(chosen) && chosen !== cardSettings.cardType)
    throw new AppError('VALIDATION', 'That card type is not offered.');
  // todo 16: geofence (a) and the BIN action: refuse before any supplier I/O
  const order = await allowCardOrder({ ...ctx, accountId });
  if (!order.ok) {
    if (order.reason === 'country')
      throw new AppError('FORBIDDEN', 'Cards are not available in your region.', 403);
    // F12: fail closed on an unknown country names the real cause, not a blocked region
    if (order.reason === 'country_unknown')
      throw new AppError(
        'FORBIDDEN',
        'We could not confirm which country you are in, so a card cannot be issued right now.',
        403,
      );
    throw new AppError('UPSTREAM_UNAVAILABLE', 'New cards are paused. Please try again later.', 503);
  }
  // R12: live mode with writes off refuses before any I/O
  assertWritesAllowed();
  // F4 + F26: a sandbox key in production never issues (fake-balance cards for real users)
  if (cardSettings.mode === 'live' && sandboxInProduction()) throw unavailable();
  const lock = `cards:create:${accountId}`;
  const token = randomUUID();
  const { ttlMs } = createLockSettings;
  if ((await getRedis().set(lock, token, 'PX', ttlMs, 'NX')) !== 'OK') throw beingCreated();
  const renew = setInterval(() => {
    getRedis()
      .eval(RENEW_OWN_LOCK, 1, lock, token, String(ttlMs))
      .catch(() => {});
  }, ttlMs / 4);
  try {
    // F5 + F22: a dead issue invoice (refunded, failed, or expired unpaid) starts a fresh attempt with a new key.
    // F6: otherwise the recorded attempt is reused as is (key and type), whatever type the user picks this time.
    const prev = await readIssueAttempt(accountId);
    let rec: IssueAttempt;
    if (prev && !(await attemptIsDead(prev))) rec = prev;
    else {
      const attempt = prev ? prev.attempt + 1 : 0;
      rec = {
        attempt,
        key: issueKey(accountId, attempt),
        cardType: chosen,
        fellBack: false,
        providerCardId: null,
        paymentId: null,
        expiresAt: null,
      };
    }
    // F5 + F22: before any supplier call, the settlement wallet must be able to pay the issue (as the filler does);
    // skipped only when this attempt's invoice already has a payment under way or done
    const budget = cardSettings.issueFeeMicros + cardSettings.relayIssueMaxFeeMicros;
    const paying = rec.paymentId ? await payStateOf(rec.paymentId) : null;
    // F30: a payment still inside its receipt window is in progress, not outcome unknown (no false critical alert)
    if (paying?.status === 'sending' && payDeps.now() - Date.parse(paying.at) < SENDING_YOUNG_MS)
      throw beingCreated();
    if (!paying) {
      const ready = await payerReady(budget);
      if (!ready.ok) {
        logger.warn({ accountId, code: ready.reason }, 'cards: issue refused before the supplier call');
        throw new AppError('UPSTREAM_UNAVAILABLE', 'New cards are paused. Please try again later.', 503);
      }
    }
    // F7: a new attempt that settlement will pay takes one slot of the daily count and budget (a replay does not)
    if (
      rec !== prev &&
      cardSettings.mode === 'live' &&
      !izipaySandbox() &&
      !(await reserveIssueBudget(budget))
    )
      throw new AppError('UPSTREAM_UNAVAILABLE', 'New cards are paused. Please try again later.', 503);
    // issue fee: one open issue payment per account; a row in review holds the account until a person closes it
    const [open] = await db
      .select({ id: cardPayments.id, status: cardPayments.status })
      .from(cardPayments)
      .where(
        and(
          eq(cardPayments.accountId, accountId),
          eq(cardPayments.kind, 'issue'),
          inArray(cardPayments.status, [...CARD_PAYMENT_OPEN]),
        ),
      );
    if (open?.status === 'review')
      throw new AppError('CONFLICT', `${REVIEW_MESSAGE} Support id ${open.id.slice(0, 8)}`, 409);
    // F6: recorded before the supplier call, so even a lost izipay answer is replayed under this key and type.
    // Design 8: a new attempt takes an email slot in the same transaction; a replay keeps its recorded slot.
    if (rec !== prev) {
      const fresh = rec;
      if (usesEmailPool())
        rec = {
          ...fresh,
          emailSlot: await pickEmailSlot((tx, slot) =>
            writeIssueAttempt(accountId, { ...fresh, emailSlot: slot }, tx),
          ),
        };
      else await writeIssueAttempt(accountId, { ...fresh, emailSlot: null });
    } else if (usesEmailPool()) {
      await assertPoolMatches();
      // an attempt recorded before the pool existed was sent with the single email, slot 1
      if (rec.emailSlot === undefined) rec = { ...rec, emailSlot: 1 };
    }
    const email = rec.emailSlot ? poolEntry(rec.emailSlot)?.email : undefined;
    if (usesEmailPool() && !email) throw new AppError('UPSTREAM_UNAVAILABLE', PAUSED_MESSAGE, 503);
    let issued: Awaited<ReturnType<ReturnType<typeof adapter>['createCard']>>;
    try {
      issued = await adapter().createCard(accountId, rec.key, rec.cardType, email);
    } catch (err) {
      if (err instanceof BalanceFundedError)
        throw await issueToReview(accountId, rec, err.providerRef, 'funded_from_balance');
      // BACKLOG 108: izipay refused the chosen type (403 CARD_TYPE_UNAVAILABLE; nothing issued, nothing charged):
      // issue the default type under its own deterministic key, recorded first so every retry replays this card.
      if (
        !(err instanceof ProviderError && err.code === 'CARD_TYPE_UNAVAILABLE') ||
        rec.cardType === cardSettings.cardType
      )
        throw err;
      const fallbackType = cardSettings.cardType;
      rec = {
        ...rec,
        key: issueKey(accountId, rec.attempt, fallbackType),
        cardType: fallbackType,
        fellBack: true,
      };
      await writeIssueAttempt(accountId, rec);
      try {
        issued = await adapter().createCard(accountId, rec.key, rec.cardType, email);
      } catch (e) {
        if (e instanceof BalanceFundedError)
          throw await issueToReview(accountId, rec, e.providerRef, 'funded_from_balance');
        throw e;
      }
    }
    // step 5: a live (not sandbox) answer with no invoice, for an attempt that never stored one, was paid by someone
    // other than this account (the izipay balance): review, never a card
    if (cardSettings.mode === 'live' && !izipaySandbox() && !issued.invoice && !rec.paymentId)
      throw await issueToReview(accountId, rec, issued.providerCardId, 'paid_without_invoice');
    // F6: card id and payment id are in the database before any payment is sent
    rec = {
      ...rec,
      providerCardId: issued.providerCardId,
      paymentId: issued.invoice?.paymentId ?? null,
      expiresAt: issued.invoice?.expiresAt ?? null,
    };
    await writeIssueAttempt(accountId, rec);
    const issuedType = rec.cardType;
    const fellBack = rec.fellBack;
    // BACKLOG 111: a live issue waits on its per-card BSC USDT invoice, paid through Relay from the settlement wallet
    // (never the izipay balance). Refused: no card row is written; a retry replays the same izipay card and invoice
    // while it can still be paid, or opens a fresh attempt once it cannot (F5 + F22).
    if (issued.invoice) {
      try {
        // F2 + F21: payInvoice takes the shared settlement lock; the wait for it counts against these 45 s, measured
        // on payInvoice's own clock (payDeps.now) so the lock wait and the Relay poll share one deadline
        await payInvoice(issued.invoice, budget, {
          untilMs: payDeps.now() + 45_000,
        });
      } catch (err) {
        if (!(err instanceof PayError)) throw err;
        logger.warn({ accountId, code: err.code }, 'cards: issue invoice not paid');
        throw new AppError('UPSTREAM_UNAVAILABLE', 'New cards are paused. Please try again later.', 503);
      }
    }
    await db
      .insert(cards)
      .values({
        accountId,
        provider: providerScope(),
        providerCardId: issued.providerCardId,
        cardRef: cardRefOf(issued.providerCardId),
        status: issued.status,
        last4: issued.last4,
      })
      .onConflictDoNothing();
    const row = await cardOf(accountId);
    if (!row) throw new AppError('INTERNAL', 'card row missing after create', 500);
    await db.insert(cardTypes).values({ cardId: row.id, cardType: issuedType }).onConflictDoNothing();
    await recordCardEmail(db, row.id, rec.emailSlot ?? null);
    await bindOne(row).catch((err) =>
      logger.warn({ cardId: row.id, err: (err as Error).message }, 'cards: bind deferred to the job'),
    );
    const view = viewOf(row, await cardTypeOf(row.id));
    return fellBack && !view.notice ? { ...view, notice: FALLBACK_MESSAGE } : view;
  } finally {
    clearInterval(renew);
    // F30: release only our own lock (a lock that expired and was taken by another request stays theirs)
    await getRedis().eval(RELEASE_OWN_LOCK, 1, lock, token);
  }
}

export async function getCard(accountId: string): Promise<CardView | null> {
  const row = await cardOf(accountId);
  return row ? viewOf(row, await cardTypeOf(row.id)) : null;
}

/**
 * BACKLOG 108: card number, expiry and CVV for the session's own card only (the row is looked up by the session's
 * account id; there is no card id input). Fresh passkey only (router). Never stored or logged; no-store.
 */
export async function cardDetails(accountId: string): Promise<CardDetails> {
  const row = await requireCard(accountId);
  if (row.status === 'pending') throw new AppError('CONFLICT', 'Your card is still being issued.', 409);
  return adapter().cardDetails(row.providerCardId as string);
}

/**
 * BACKLOG 108: every card shares one cardholder email (IZIPAY_CARDHOLDER_EMAIL), so the card's email OTP and Apple Pay
 * code are shown on the site instead. Own card only; never stored or logged; no-store.
 */
export async function cardCodes(
  accountId: string,
  kind: 'otp' | 'applePay',
): Promise<CardCodes & { label: { emailNumber: number | null; last4: string | null } }> {
  const row = await requireCard(accountId);
  // design 8: the label is the email number and the card's last 4, never the email itself
  const [em] = await db
    .select({ slot: cardEmails.slot })
    .from(cardEmails)
    .where(eq(cardEmails.cardId, row.id));
  const label = { emailNumber: em?.slot ?? null, last4: row.last4 ?? null };
  if (kind === 'applePay' && (await cardTypeOf(row.id)) !== APPLEPAY_TYPE)
    throw new AppError('VALIDATION', 'Apple Pay codes are only for Apple Pay cards.');
  const a = adapter();
  try {
    const codes =
      kind === 'otp'
        ? await a.cardOtp(row.providerCardId as string)
        : await a.applePayCode(row.providerCardId as string);
    return { ...codes, label };
  } catch (err) {
    if (err instanceof ProviderError)
      throw new AppError('UPSTREAM_UNAVAILABLE', 'Card codes are unavailable. Try again shortly.', 503);
    throw err;
  }
}

/** Supplier freeze when supported; otherwise a soft freeze (R15). Either way reloads are refused. */
export async function freezeCard(accountId: string): Promise<CardView & { soft: boolean }> {
  const row = await requireCard(accountId);
  let soft = true;
  try {
    soft = (await adapter().freezeCard(row.providerCardId as string)) === 'unsupported';
  } catch (err) {
    logger.warn(
      { cardId: row.id, err: (err as Error).message },
      'cards: supplier freeze failed, soft freeze',
    );
  }
  const [updated] = await db.update(cards).set({ status: 'frozen' }).where(eq(cards.id, row.id)).returning();
  return { ...viewOf(updated as CardRow, await cardTypeOf(row.id)), soft };
}

export async function unfreezeCard(accountId: string): Promise<CardView> {
  const row = await requireCard(accountId);
  if (row.status !== 'frozen') return viewOf(row, await cardTypeOf(row.id));
  const res = await adapter().unfreezeCard(row.providerCardId as string);
  if (res !== 'active' && res !== 'unsupported')
    throw new AppError('UPSTREAM_UNAVAILABLE', 'Try again shortly.');
  const [updated] = await db.update(cards).set({ status: 'issued' }).where(eq(cards.id, row.id)).returning();
  return viewOf(updated as CardRow, await cardTypeOf(row.id));
}

const BOUND_KEY = 'cards:bound';

/** Binds the card's cardRef to its account on ReloadEscrow (filler key), once. */
export async function bindOne(row: CardRow): Promise<'bound' | 'already' | 'skipped'> {
  const e = escrow();
  if (!e || !row.cardRef) return 'skipped';
  if (await getRedis().sismember(BOUND_KEY, row.cardRef)) return 'already';
  const [acct] = await db
    .select({ address: accounts.address })
    .from(accounts)
    .where(eq(accounts.id, row.accountId));
  if (!acct) return 'skipped';
  const owner = await e.cardOwner(row.cardRef);
  if (owner !== zeroAddress) {
    if (getAddress(owner) !== getAddress(acct.address))
      logger.error({ cardId: row.id }, 'cards: cardRef bound to another account on chain');
    await getRedis().sadd(BOUND_KEY, row.cardRef);
    return 'already';
  }
  const r = await e.bindCard(row.cardRef, getAddress(acct.address));
  if (r.status !== 'success') throw new Error(`bindCard ${r.status}`);
  await getRedis().sadd(BOUND_KEY, row.cardRef);
  return 'bound';
}

/**
 * Promotes cards created as pending (izipay live issues 30-90 s after paid_pending_issue) to issued with their last4,
 * or to failed (izipay refunds a failed issue). Polls the supplier: there is no public webhook URL to rely on.
 */
export async function promotePending(max = 10): Promise<{ issued: number; failed: number }> {
  const out = { issued: 0, failed: 0 };
  const a = adapter();
  if (!a.cardStatus) return out;
  const rows = await db.select().from(cards).where(eq(cards.status, 'pending')).limit(max);
  for (const row of rows) {
    try {
      const s = await a.cardStatus(row.providerCardId as string);
      if (s.status === 'pending') continue;
      await db
        .update(cards)
        .set({ status: s.status, ...(s.last4 ? { last4: s.last4 } : {}) })
        .where(and(eq(cards.id, row.id), eq(cards.status, 'pending')));
      out[s.status]++;
    } catch (err) {
      logger.warn({ cardId: row.id, err: (err as Error).message }, 'cards: pending card check failed');
    }
  }
  return out;
}

/** Job: bind every issued card not yet bound (KEEP-1: one bad card never stops the pass). */
export async function bindPass(max = 50): Promise<{ bound: number; failed: number }> {
  await promotePending().catch((err) =>
    logger.warn({ err: (err as Error).message }, 'cards: pending promote pass failed'),
  );
  const rows = await db
    .select()
    .from(cards)
    .where(and(inArray(cards.status, ['issued', 'frozen'])))
    .limit(500);
  let bound = 0;
  let failed = 0;
  for (const row of rows) {
    if (bound + failed >= max) break;
    try {
      if ((await bindOne(row)) === 'bound') bound++;
    } catch (err) {
      failed++;
      logger.warn({ cardId: row.id, err: (err as Error).message }, 'cards: bind failed');
    }
  }
  return { bound, failed };
}
