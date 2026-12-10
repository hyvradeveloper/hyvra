import { randomUUID } from 'node:crypto';
import { and, eq, inArray, sql } from 'drizzle-orm';
import { erc20Abi, getAddress, zeroAddress } from 'viem';
import { db } from '../../db/client';
import { accounts, CARD_PAYMENT_OPEN, cardEmails, cardPayments, cards, cardTypes, kv } from '../../db/schema';
import { sendAlert } from '../../lib/alerts';
import { AppError } from '../../lib/errors';
import { logger } from '../../lib/logger';
import { getRedis } from '../../lib/redis';
import { publicClient } from '../../lib/viem';
import { INVOICE_DEST, invoiceUnits, relaySettings } from '../relay/client';
import { escrow } from '../reload/escrow';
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

/**
 * Issue fee design 3 step 8: the attempt's invoice is dead when its payment row is `refunded` or `expired` (a fresh
 * attempt opens with a new key). `review` is never dead: a person closes it. An attempt with no payment row yet
 * (izipay answer lost before the row was written) is dead only once its recorded invoice expiry has passed: with no
 * row there is no build, so nothing could have been paid.
 */
async function attemptIsDead(a: IssueAttempt): Promise<boolean> {
  if (!a.paymentId) return false;
  const [row] = await db
    .select({ status: cardPayments.status })
    .from(cardPayments)
    .where(eq(cardPayments.paymentId, a.paymentId));
  if (row) return row.status === 'refunded' || row.status === 'expired';
  const expires = a.expiresAt ? Date.parse(a.expiresAt) : Number.NaN;
  return Number.isFinite(expires) && expires <= issueDeps.now();
}

/** Chain reads and the clock of card issue (swapped in tests). */
export const issueDeps = {
  usdcBalance: (owner: string): Promise<bigint> =>
    publicClient.readContract({
      address: getAddress(relaySettings.usdc),
      abi: erc20Abi,
      functionName: 'balanceOf',
      args: [getAddress(owner)],
    }) as Promise<bigint>,
  now: () => Date.now(),
};

const PAUSED = () =>
  new AppError('UPSTREAM_UNAVAILABLE', 'New cards are paused. Please try again later.', 503);
const usdcText = (micros: bigint) => {
  const whole = micros / 1_000_000n;
  const frac = (micros % 1_000_000n).toString().padStart(6, '0').replace(/0+$/, '');
  return frac ? `${whole}.${frac}` : whole.toString();
};

export const ISSUE_ACCOUNT_DAY_MESSAGE =
  'You have started the most card payments allowed today. Please try again tomorrow.';

/** An issue attempt that reached paid: its deposit landed (or later). Only these count toward CARD_ISSUE_DAILY_MAX. */
export const ISSUE_PAID_STATUSES = ['deposited', 'processing', 'done', 'refunded', 'review'] as const;

/**
 * Issue fee design 3 step 2, sybil-hard: unpaid issue invoices still payable (all accounts, an invoice past its expiry
 * leaves the count with it) under CARD_MAX_UNPAID_INVOICES, and issue attempts opened today (UTC) that reached paid
 * under CARD_ISSUE_DAILY_MAX. An unpaid invoice costs only gas, so it never fills the daily cap; a paid one costs the
 * issue fee. Counts on card_payments.
 */
async function issueCounts(): Promise<{ unpaid: number; paidToday: number }> {
  const now = issueDeps.now();
  const dayStart = `${new Date(now).toISOString().slice(0, 10)}T00:00:00Z`;
  const nowIso = new Date(now).toISOString();
  const paid = sql.raw(ISSUE_PAID_STATUSES.map((x) => `'${x}'`).join(', '));
  const [c] = await db
    .select({
      unpaid:
        sql<number>`count(*) filter (where ${cardPayments.status} = 'invoiced' and ${cardPayments.invoiceExpiresAt} > ${nowIso}::timestamptz)`.mapWith(
          Number,
        ),
      paidToday:
        sql<number>`count(*) filter (where ${cardPayments.status} in (${paid}) and ${cardPayments.createdAt} >= ${dayStart}::timestamptz)`.mapWith(
          Number,
        ),
    })
    .from(cardPayments)
    .where(eq(cardPayments.kind, 'issue'));
  return { unpaid: c?.unpaid ?? 0, paidToday: c?.paidToday ?? 0 };
}

const capAlert = (unpaid: number, paidToday: number) =>
  sendAlert('card_pay:unpaid_cap', 'critical', 'card_pay:unpaid_cap: new cards refused', {
    unpaid,
    maxUnpaid: cardSettings.maxUnpaidInvoices,
    paidToday,
    dailyMax: cardSettings.issueDailyMax,
  });

/** One ops alert per breach window (sendAlert dedupes by key). */
async function issueCapsOk(inflight = 1): Promise<boolean> {
  const c = await issueCounts();
  // `inflight` counts this request and every other new attempt between its cap check and its row (izipay call open)
  const unpaid = c.unpaid + inflight;
  if (unpaid <= cardSettings.maxUnpaidInvoices && c.paidToday < cardSettings.issueDailyMax) return true;
  await capAlert(unpaid, c.paidToday);
  return false;
}

/**
 * card.payBuild for an issue: the account must still hold the fee plus the Relay cap (it can have passed the USDC on
 * since create), and today's paid issues must be under CARD_ISSUE_DAILY_MAX. Builds racing each other can land a few
 * past the cap (each is a real paid card); the cap bounds paid issues, the unpaid ceiling bounds free invoices.
 */
export async function assertIssueBuildAllowed(address: string): Promise<void> {
  const need = cardSettings.issueFeeMicros + cardSettings.relayIssueMaxFeeMicros;
  if ((await issueDeps.usdcBalance(address)) < need)
    throw new AppError(
      'INSUFFICIENT_BALANCE',
      `You need ${usdcText(need)} USDC in your account to pay for the card.`,
      400,
    );
  const c = await issueCounts();
  if (c.paidToday >= cardSettings.issueDailyMax) {
    await capAlert(c.unpaid, c.paidToday);
    throw PAUSED();
  }
}

/** In-flight new issue attempts (a slot taken before the izipay call, released once the row exists or on refusal). */
const ISSUE_SLOTS = 'cards:issue:inflight';
/** A slot older than this is a crashed request's and no longer counts (longer than the worst create, F30). */
const ISSUE_SLOT_TTL_MS = 10 * 60_000;
const TAKE_ISSUE_SLOT =
  "redis.call('zremrangebyscore', KEYS[1], '-inf', ARGV[1]) redis.call('zadd', KEYS[1], ARGV[2], ARGV[3]) redis.call('pexpire', KEYS[1], ARGV[4]) return redis.call('zcard', KEYS[1])";

/**
 * Sybil and race guard on the shared caps: one account opens at most CARD_ISSUE_ACCOUNT_DAILY_MAX issue attempts a
 * UTC day (expired ones count), and a slot is taken atomically before the caps are read, so creates from many
 * accounts at once all see each other. Returns the slot to release (in the caller's finally).
 */
async function takeIssueSlot(accountId: string): Promise<string> {
  const now = issueDeps.now();
  const dayStart = `${new Date(now).toISOString().slice(0, 10)}T00:00:00Z`;
  const [mine] = await db
    .select({ n: sql<number>`count(*)`.mapWith(Number) })
    .from(cardPayments)
    .where(
      and(
        eq(cardPayments.accountId, accountId),
        eq(cardPayments.kind, 'issue'),
        sql`${cardPayments.createdAt} >= ${dayStart}::timestamptz`,
      ),
    );
  if ((mine?.n ?? 0) >= cardSettings.issueAccountDailyMax)
    throw new AppError('RATE_LIMITED', ISSUE_ACCOUNT_DAY_MESSAGE, 429);
  const slot = `${accountId}:${randomUUID()}`;
  const wall = Date.now();
  const inflight = Number(
    await getRedis().eval(
      TAKE_ISSUE_SLOT,
      1,
      ISSUE_SLOTS,
      String(wall - ISSUE_SLOT_TTL_MS),
      String(wall),
      slot,
      String(ISSUE_SLOT_TTL_MS),
    ),
  );
  if (!(await issueCapsOk(inflight))) {
    await releaseIssueSlot(slot);
    throw PAUSED();
  }
  return slot;
}

const releaseIssueSlot = async (slot: string | null): Promise<void> => {
  if (slot) await getRedis().zrem(ISSUE_SLOTS, slot);
};

/** card.create answer while the issue invoice waits on the account's own payment (design 3 step 4). */
export type PendingIssue = {
  /** pending_payment: the invoice waits on the account's payment; processing: paid, being bridged or issued. */
  status: 'pending_payment' | 'processing';
  /** card_payments row id (card.payBuild input). */
  paymentId: string;
  /** Issue fee izipay invoiced, USD micros. */
  issueFee: string;
  /** Most the Relay fee may be (RELAY_ISSUE_MAX_FEE_MICROS); the exact fee comes with the built operation. */
  relayFeeMax: string;
  invoiceExpiresAt: string;
};

const pendingOf = (r: typeof cardPayments.$inferSelect): PendingIssue => ({
  // as topup's answerOf: only an invoiced row is waiting to be paid (a reload must follow, never rebuild, a paid one)
  status: r.status === 'invoiced' ? 'pending_payment' : 'processing',
  paymentId: r.id,
  issueFee: r.amount.toString(),
  relayFeeMax: cardSettings.relayIssueMaxFeeMicros.toString(),
  invoiceExpiresAt: r.invoiceExpiresAt.toISOString(),
});

/**
 * Design 3 step 3: an invoice above the issue fee shown, or with no expiry, is never shown as payable. Nothing is
 * written; the alert names the izipay card so a person can follow it up.
 */
async function refuseInvoice(accountId: string, providerCardId: string, why: string): Promise<AppError> {
  await sendAlert('card_pay:invoice_refused', 'warning', `card_pay:invoice_refused: ${why}`, {
    accountId,
    providerCardId,
  });
  return PAUSED();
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
      invoiceExpiresAt: new Date(issueDeps.now()),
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

/**
 * card.create. One card per account at launch (R16): a second create returns the existing card. A live issue answers
 * the pending payment the account pays itself (issue fee design 3); mock and the izipay sandbox write the card at once.
 */
export async function requestCard(
  accountId: string,
  ctx: { ipCountry: string | null } = { ipCountry: null },
  cardType?: string,
): Promise<CardView | PendingIssue> {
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
  let issueSlot: string | null = null;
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
    // issue fee: one open issue payment per account. An unpaid or paying row answers that payment (no second izipay
    // call); a row in review holds the account until a person closes it.
    const [open] = await db
      .select()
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
    if (open) return pendingOf(open);
    // the account pays its own invoice (live izipay, not the sandbox): it must hold the fee plus the Relay cap first
    const pays = cardSettings.mode === 'live' && !izipaySandbox();
    if (pays) {
      const need = cardSettings.issueFeeMicros + cardSettings.relayIssueMaxFeeMicros;
      const [acct] = await db
        .select({ address: accounts.address })
        .from(accounts)
        .where(eq(accounts.id, accountId));
      if (!acct) throw new AppError('NOT_FOUND', 'Account not found.', 404);
      const held = await issueDeps.usdcBalance(acct.address);
      if (held < need)
        throw new AppError(
          'INSUFFICIENT_BALANCE',
          `You need ${usdcText(need)} USDC in your account to pay for the card.`,
          400,
        );
      // a new attempt takes a slot of the unpaid and daily counts; a replay of the recorded attempt does not
      if (rec !== prev) issueSlot = await takeIssueSlot(accountId);
    }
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
    if (pays && !issued.invoice && !rec.paymentId)
      throw await issueToReview(accountId, rec, issued.providerCardId, 'paid_without_invoice');
    // design 3 step 3: refuse an invoice above the issue fee shown, or one with no expiry, before it is payable
    const inv = issued.invoice;
    if (inv) {
      const scale = 10n ** BigInt(INVOICE_DEST[inv.network].decimals - 6);
      let units: bigint;
      try {
        units = invoiceUnits(inv.payAmount, inv.network);
      } catch {
        throw await refuseInvoice(accountId, issued.providerCardId, 'invoice amount unreadable');
      }
      if (units > cardSettings.issueFeeMicros * scale)
        throw await refuseInvoice(accountId, issued.providerCardId, 'invoice above the issue fee');
      if (!inv.expiresAt || !Number.isFinite(Date.parse(inv.expiresAt)))
        throw await refuseInvoice(accountId, issued.providerCardId, 'invoice has no expiry');
    }
    // F6: card id and payment id are in the database before anything is payable
    rec = {
      ...rec,
      providerCardId: issued.providerCardId,
      paymentId: inv?.paymentId ?? null,
      expiresAt: inv?.expiresAt ?? null,
    };
    await writeIssueAttempt(accountId, rec);
    const issuedType = rec.cardType;
    const fellBack = rec.fellBack;
    // issue fee design 3 step 4: a live issue waits on its invoice, paid by the account itself (card.payBuild). One
    // card_payments row, no cards row: the worker writes the card once izipay issues it.
    if (inv) {
      await db
        .insert(cardPayments)
        .values({
          accountId,
          kind: 'issue',
          status: 'invoiced',
          amount: cardSettings.issueFeeMicros.toString(),
          network: inv.network,
          izipayCardId: issued.providerCardId,
          paymentId: inv.paymentId,
          payAddress: inv.payAddress,
          payAmount: inv.payAmount,
          invoiceExpiresAt: new Date(inv.expiresAt as string),
          emailSlot: rec.emailSlot ?? null,
          maxTotal: (cardSettings.issueFeeMicros + cardSettings.relayIssueMaxFeeMicros).toString(),
          // the daily count reads created_at on the same clock as its day window
          createdAt: new Date(issueDeps.now()),
        })
        .onConflictDoNothing();
      const [row] = await db.select().from(cardPayments).where(eq(cardPayments.paymentId, inv.paymentId));
      if (!row || row.accountId !== accountId || row.kind !== 'issue')
        throw new AppError('INTERNAL', 'card payment row missing after create', 500);
      if (row.status === 'review')
        throw new AppError('CONFLICT', `${REVIEW_MESSAGE} Support id ${row.id.slice(0, 8)}`, 409);
      return pendingOf(row);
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
    // the row (if any) now counts in the caps; a refused or failed attempt frees its slot
    await releaseIssueSlot(issueSlot);
    // F30: release only our own lock (a lock that expired and was taken by another request stays theirs)
    await getRedis().eval(RELEASE_OWN_LOCK, 1, lock, token);
  }
}

/** requestCard for callers that need the card itself (mock, sandbox, fork scripts): a pending payment is refused. */
export async function createCard(
  accountId: string,
  ctx: { ipCountry: string | null } = { ipCountry: null },
  cardType?: string,
): Promise<CardView> {
  const v = await requestCard(accountId, ctx, cardType);
  if ('paymentId' in v) throw new AppError('CONFLICT', 'Waiting for your payment', 409);
  return v;
}

/**
 * Issue fee design 3 step 7: izipay issued the card a `processing` issue payment paid for. Writes the card, its type and
 * email rows once (each insert is idempotent), binds it, then moves the row `processing` -> `done` (conditional).
 */
export async function finishIssue(
  row: typeof cardPayments.$inferSelect,
  last4: string | null,
): Promise<'done' | 'skipped' | 'mismatch'> {
  if (row.kind !== 'issue' || row.status !== 'processing' || !row.izipayCardId) return 'skipped';
  const rec = await readIssueAttempt(row.accountId);
  const cardType = rec?.providerCardId === row.izipayCardId ? rec.cardType : cardSettings.cardType;
  await db
    .insert(cards)
    .values({
      accountId: row.accountId,
      provider: providerScope(),
      providerCardId: row.izipayCardId,
      cardRef: cardRefOf(row.izipayCardId),
      status: 'issued',
      last4,
    })
    .onConflictDoNothing();
  const card = await cardOf(row.accountId);
  // the caller moves the row to review with one alert (a paid issue never stays in processing with no card)
  if (!card || card.providerCardId !== row.izipayCardId) return 'mismatch';
  await db.insert(cardTypes).values({ cardId: card.id, cardType }).onConflictDoNothing();
  await recordCardEmail(db, card.id, row.emailSlot ?? null);
  await bindOne(card).catch((err) =>
    logger.warn({ cardId: card.id, err: (err as Error).message }, 'cards: bind deferred to the job'),
  );
  const done = await db
    .update(cardPayments)
    .set({
      status: 'done',
      cardId: card.id,
      doneAt: new Date(issueDeps.now()),
      updatedAt: new Date(issueDeps.now()),
    })
    .where(and(eq(cardPayments.id, row.id), eq(cardPayments.status, 'processing')))
    .returning({ id: cardPayments.id });
  return done.length ? 'done' : 'skipped';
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
