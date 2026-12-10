import { getRedis } from '../../lib/redis';
import {
  type CardTxn,
  decimalToUnits,
  type InvoiceNetwork,
  identifier,
  microsToDecimal,
  normalizeCard,
  normalizeInvoice,
  normalizeTransaction,
  PAY_CURRENCY,
  record,
  type StoredInvoice,
  sha256,
  str,
} from './domain';
import { type SupplierFee, supplierFeeFromResponse, supplierFeeOf } from './fees';
import { ProviderError, provider } from './provider';
import { assertWritesAllowed, cardSettings, izipaySandbox, providerScope } from './settings';

export type { CardTxn, StoredInvoice };
export type ReloadState = 'credited' | 'pending' | 'rejected';
/** Full card number, expiry and CVV (BACKLOG 108). Never stored, cached or logged. */
export type CardDetails = { number: string; expMonth: string; expYear: string; cvv: string };
/** A card code (email OTP or Apple Pay code). Never stored, cached or logged. */
export type CardCode = { code: string; kind: string | null; receivedAt: string | null };
export type CardCodes = { codes: CardCode[]; windowMinutes: number | null };
export const APPLEPAY_TYPE = 'mastercard_applepay';

/** Spec section 2 method list. izipay implements it over HTTPS; the mock implements it fully in Redis. */
export interface CardAdapter {
  readonly kind: 'mock' | 'izipay';
  createCard(
    accountId: string,
    idempotencyKey: string,
    cardType?: string,
    /** Issue fee design 8: the team cardholder email of the attempt's slot (live izipay requires it). */
    cardholderEmail?: string,
  ): Promise<{
    providerCardId: string;
    last4: string | null;
    status: 'issued' | 'pending';
    /** Live (BACKLOG 111): the per-card BSC USDT invoice the issue waits on, paid through Relay. */
    invoice?: StoredInvoice;
  }>;
  /** Issue state of a card created as pending (izipay live: paid_pending_issue, then issued 30-90 s later). */
  cardStatus?(
    providerCardId: string,
  ): Promise<{ status: 'issued' | 'pending' | 'failed'; last4: string | null }>;
  reloadCard(
    providerCardId: string,
    amountMicros: bigint,
    idempotencyKey: string,
  ): Promise<{
    providerRef: string;
    state: ReloadState;
    invoice?: StoredInvoice;
    /** The supplier's own fee lines for this top-up, when it answers them (quote equals execution check). */
    supplier?: Omit<SupplierFee, 'network'>;
  }>;
  reloadStatus(providerRef: string): Promise<ReloadState | 'unknown'>;
  getCardBalance(providerCardId: string): Promise<{ balanceMicros: bigint; at: Date }>;
  freezeCard(providerCardId: string): Promise<'frozen' | 'unsupported'>;
  unfreezeCard(providerCardId: string): Promise<'active' | 'unsupported'>;
  /** Never stored; the API answers it with `cache-control: no-store`. */
  cardDetails(providerCardId: string): Promise<CardDetails>;
  /** Recent email OTP codes (izipay GET /cards/{id}/otp, last window_minutes). */
  cardOtp(providerCardId: string): Promise<CardCodes>;
  /** Apple Pay code (izipay GET /cards/{id}/apple-pay-code; applepay cards only, live only). */
  applePayCode(providerCardId: string): Promise<CardCodes>;
  /** Feeds card_txns. */
  transactions(providerCardId: string, offset: number): Promise<CardTxn[]>;
  refundUnused?(providerCardId: string): Promise<'ok' | 'unsupported'>;
}

// ---------------------------------------------------------------- mock (default until BACKLOG 7 is answered)

/** Test controls for the mock supplier (in-process only). */
export const mockControl = {
  /** Card types the mock refuses with CARD_TYPE_UNAVAILABLE (izipay closed mastercard_applepay in the sandbox). */
  unavailableTypes: new Set<string>(),
  /** State the next new reload gets; then it resets to 'credited'. */
  nextReloadState: 'credited' as ReloadState,
  freezeSupported: true,
  /** Count of real credits applied (one per idempotency key), for the crash-resume test. */
  credits: 0,
  reset() {
    this.nextReloadState = 'credited';
    this.freezeSupported = true;
    this.credits = 0;
    this.unavailableTypes.clear();
  },
};

type MockCard = { last4: string; balance: string; frozen: boolean };
type MockReload = { providerRef: string; card: string; amount: string; state: ReloadState };
const mk = (...parts: string[]) => `cards:mock:${providerScope()}:${parts.join(':')}`;

async function mockCard(id: string): Promise<MockCard> {
  const raw = await getRedis().get(mk('card', id));
  if (!raw) throw new ProviderError('rejected', 'validation');
  return JSON.parse(raw) as MockCard;
}

async function mockCredit(r: MockReload): Promise<void> {
  const redis = getRedis();
  const card = await mockCard(r.card);
  // the mock stands in for izipay: the card gets the amount less izipay's fee lines, as the quote shows
  const onCard = supplierFeeOf(BigInt(r.amount)).onCardMicros;
  card.balance = (BigInt(card.balance) + onCard).toString();
  await redis.set(mk('card', r.card), JSON.stringify(card));
  const txn = {
    transaction_id: `rl_${r.providerRef}`,
    amount: microsToDecimal(onCard),
    is_credit: true,
    currency: 'USD',
    status: 'completed',
    occurred_at: new Date().toISOString(),
    merchant: 'Hyvra reload',
  };
  await redis.rpush(mk('txns', r.card), JSON.stringify(txn));
  mockControl.credits++;
}

/** Mock-only: moves a pending reload to its final state (stands in for the supplier settling an invoice). */
export async function mockSettle(providerRef: string, state: 'credited' | 'rejected'): Promise<void> {
  const redis = getRedis();
  const key = await redis.get(mk('ref', providerRef));
  if (!key) throw new ProviderError('rejected', 'validation');
  const r = JSON.parse((await redis.get(mk('reload', key))) as string) as MockReload;
  if (r.state !== 'pending') return;
  r.state = state;
  await redis.set(mk('reload', key), JSON.stringify(r));
  if (state === 'credited') await mockCredit(r);
}

/** Mock-only: a card purchase, so sync has something to pull. */
export async function mockSpend(
  providerCardId: string,
  amountMicros: bigint,
  merchant = 'Coffee',
): Promise<void> {
  const n = await getRedis().llen(mk('txns', providerCardId));
  await getRedis().rpush(
    mk('txns', providerCardId),
    JSON.stringify({
      transaction_id: `sp_${sha256(`${providerCardId}:${n}`).slice(0, 20)}`,
      amount: microsToDecimal(amountMicros),
      is_credit: false,
      currency: 'USD',
      mcc: '5814',
      status: 'completed',
      occurred_at: new Date().toISOString(),
      merchant,
    }),
  );
}

export const mockAdapter: CardAdapter = {
  kind: 'mock',
  async createCard(_accountId, idempotencyKey, cardType) {
    if (cardType && mockControl.unavailableTypes.has(cardType))
      throw new ProviderError('rejected', 'unavailable', 'CARD_TYPE_UNAVAILABLE');
    const redis = getRedis();
    const id = `mock_${sha256(`card:${idempotencyKey}`).slice(0, 24)}`;
    const digits = BigInt(`0x${sha256(id).slice(0, 8)}`)
      .toString()
      .slice(-4)
      .padStart(4, '0');
    await redis.set(mk('card', id), JSON.stringify({ last4: digits, balance: '0', frozen: false }), 'NX');
    const card = await mockCard(id);
    return { providerCardId: id, last4: card.last4, status: 'issued' };
  },
  async reloadCard(providerCardId, amountMicros, idempotencyKey) {
    const redis = getRedis();
    const card = await mockCard(providerCardId);
    const existing = await redis.get(mk('reload', idempotencyKey));
    if (existing) {
      const r = JSON.parse(existing) as MockReload;
      return { providerRef: r.providerRef, state: r.state, ...mockSupplier(r) };
    }
    const state: ReloadState = card.frozen ? 'rejected' : mockControl.nextReloadState;
    mockControl.nextReloadState = 'credited';
    const r: MockReload = {
      providerRef: `mt_${sha256(`reload:${idempotencyKey}`).slice(0, 24)}`,
      card: providerCardId,
      amount: amountMicros.toString(),
      state,
    };
    if ((await redis.set(mk('reload', idempotencyKey), JSON.stringify(r), 'NX')) !== 'OK')
      return this.reloadCard(providerCardId, amountMicros, idempotencyKey);
    await redis.set(mk('ref', r.providerRef), idempotencyKey);
    if (state === 'credited') await mockCredit(r);
    return { providerRef: r.providerRef, state, ...mockSupplier(r) };
  },
  async reloadStatus(providerRef) {
    const redis = getRedis();
    const key = await redis.get(mk('ref', providerRef));
    if (!key) return 'unknown';
    return (JSON.parse((await redis.get(mk('reload', key))) as string) as MockReload).state;
  },
  async getCardBalance(providerCardId) {
    const card = await mockCard(providerCardId);
    return { balanceMicros: BigInt(card.balance), at: new Date() };
  },
  async freezeCard(providerCardId) {
    if (!mockControl.freezeSupported) return 'unsupported';
    const card = await mockCard(providerCardId);
    card.frozen = true;
    await getRedis().set(mk('card', providerCardId), JSON.stringify(card));
    return 'frozen';
  },
  async unfreezeCard(providerCardId) {
    if (!mockControl.freezeSupported) return 'unsupported';
    const card = await mockCard(providerCardId);
    card.frozen = false;
    await getRedis().set(mk('card', providerCardId), JSON.stringify(card));
    return 'active';
  },
  async cardDetails(providerCardId) {
    const card = await mockCard(providerCardId);
    // fake test values only (a 2-series Mastercard test range shape), never a real card
    const h = sha256(`details:${providerCardId}`);
    return {
      number: `222100000000${card.last4}`,
      expMonth: String((Number.parseInt(h.slice(0, 2), 16) % 12) + 1).padStart(2, '0'),
      expYear: '2029',
      cvv: String(Number.parseInt(h.slice(2, 6), 16) % 1000).padStart(3, '0'),
    };
  },
  async cardOtp(providerCardId) {
    await mockCard(providerCardId);
    const raw = await getRedis().lrange(mk('otp', providerCardId), 0, 9);
    return { codes: raw.map((r) => JSON.parse(r) as CardCode), windowMinutes: 30 };
  },
  async applePayCode(providerCardId) {
    await mockCard(providerCardId);
    const raw = await getRedis().get(mk('apc', providerCardId));
    return { codes: raw ? [JSON.parse(raw) as CardCode] : [], windowMinutes: null };
  },
  async transactions(providerCardId, offset) {
    const raw = await getRedis().lrange(mk('txns', providerCardId), offset, offset + 99);
    return raw.map((r) => normalizeTransaction(JSON.parse(r))).filter((t): t is CardTxn => t !== null);
  },
};

function mockSupplier(r: MockReload): { supplier?: Omit<SupplierFee, 'network'> } {
  if (r.state !== 'credited') return {};
  const { network: _n, ...supplier } = supplierFeeOf(BigInt(r.amount));
  return { supplier };
}

/** Mock-only: a code arrives for the card (stands in for izipay's card.otp / sandbox otp). */
export async function mockCode(
  providerCardId: string,
  code: string,
  kind: 'payment_3ds' | 'apple_pay' = 'payment_3ds',
): Promise<void> {
  const row = JSON.stringify({ code, kind, receivedAt: new Date().toISOString() } satisfies CardCode);
  if (kind === 'apple_pay') await getRedis().set(mk('apc', providerCardId), row);
  else await getRedis().lpush(mk('otp', providerCardId), row);
}

/** izipay codes answer: {codes:[{code, kind, received_at}], window_minutes} (sandbox 2026-12-09), or one {code}. */
export function normalizeCodes(value: unknown): CardCodes {
  const data = record(value);
  const list = Array.isArray(data.codes) ? data.codes : data.code !== undefined ? [data] : [];
  const codes = list
    .map((v) => {
      const c = record(v);
      const code = typeof c.code === 'string' || typeof c.code === 'number' ? String(c.code) : '';
      if (!/^[A-Za-z0-9-]{3,16}$/.test(code)) return null;
      const receivedAt = str(c.received_at ?? c.created_at ?? c.expires_at, 40);
      return { code, kind: str(c.kind, 32), receivedAt };
    })
    .filter((c): c is CardCode => c !== null)
    .sort((a, b) => (b.receivedAt ?? '').localeCompare(a.receivedAt ?? ''))
    .slice(0, 10);
  const minutes = Number(data.window_minutes);
  return { codes, windowMinutes: Number.isFinite(minutes) && minutes > 0 ? minutes : null };
}

// ---------------------------------------------------------------- izipay (live; behind IZIPAY_MODE=live)

/** izipay minimum top-up amount ($5). */
export const IZIPAY_MIN_TOPUP_MICROS = 5_000_000n;

const RELOAD_STATES: Record<string, ReloadState> = {
  completed: 'credited',
  credited: 'credited',
  success: 'credited',
  pending: 'pending',
  pending_payment: 'pending',
  processing: 'pending',
  failed: 'rejected',
  expired: 'rejected',
  rejected: 'rejected',
};

/** izipay top-up network bucket -> the invoice network Relay pays (trc20 -> Tron USDT, bsc -> BSC USDT). */
export const topupInvoiceNetwork = (): InvoiceNetwork =>
  cardSettings.topupNetwork === 'bsc' ? 'bsc' : 'tron';

/** A live answer that waits on payment must carry a complete invoice for the requested network, or nothing is paid. */
function liveInvoice(data: unknown, network: InvoiceNetwork): StoredInvoice {
  let invoice: StoredInvoice | null;
  try {
    invoice = normalizeInvoice(data, network);
  } catch {
    throw new ProviderError('unknown', 'invalid_response');
  }
  if (!invoice) throw new ProviderError('unknown', 'invalid_response');
  return invoice;
}

/**
 * Issue fee step 5: izipay must never pay a card or top-up from the izipay account balance.
 * An answer that says so, or a FIRST answer (not an idempotent replay) that is already paid, issued or credited with no
 * invoice, is refused; the card service puts the payment in review with a critical alert. Live keys only.
 */
export const FUNDED_FROM_BALANCE = 'FUNDED_FROM_BALANCE';
export class BalanceFundedError extends ProviderError {
  constructor(public readonly providerRef: string | null) {
    super('unknown', 'invalid_response', FUNDED_FROM_BALANCE);
  }
}
function refuseBalanceFunded(data: unknown, paidWithoutInvoice: boolean): void {
  if (izipaySandbox()) return;
  const d = record(data);
  const fundedFrom = str(d.funded_from)?.toLowerCase();
  const duplicate = d.duplicate === true;
  if (fundedFrom === 'balance' || (paidWithoutInvoice && !duplicate))
    throw new BalanceFundedError(identifier(d.card_id ?? d.topup_id ?? d.id));
}

export const izipayAdapter: CardAdapter = {
  kind: 'izipay',
  async createCard(_accountId, idempotencyKey, cardType, cardholderEmail) {
    assertWritesAllowed();
    // izipay requires cardholder_email; refuse before any I/O rather than spend a 400 (and a daily slot)
    if (!cardholderEmail || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(cardholderEmail))
      throw new ProviderError('not_sent', 'validation');
    const data = await provider.issue(
      JSON.stringify({
        cardholder_email: cardholderEmail,
        card_type: cardType ?? cardSettings.cardType,
        client_card_ref: idempotencyKey,
        // BACKLOG 111: a per-card BSC USDT invoice paid through Relay; the sandbox keeps its confirm path (fake balance)
        pay_currency: izipaySandbox() ? 'balance' : PAY_CURRENCY.bsc,
      }),
      idempotencyKey,
    );
    const card = normalizeCard(data);
    if (!card.providerCardId) throw new ProviderError('unknown', 'invalid_response');
    // an issue already paid (paid_pending_issue, e.g. a replay after the invoice was paid) waits on izipay, not on us
    const paid = /^paid/.test(str(record(data).issue_status)?.toLowerCase() ?? '');
    refuseBalanceFunded(data, card.issued || paid);
    if (!izipaySandbox() && !card.issued && !paid) {
      const invoice = liveInvoice(data, 'bsc');
      return { providerCardId: card.providerCardId, last4: card.last4, status: 'pending', invoice };
    }
    // an idempotent replay ("duplicate": true) answers without the card object: read last4 from the card itself
    const last4 =
      card.last4 ?? (card.issued ? normalizeCard(await provider.card(card.providerCardId)).last4 : null);
    return { providerCardId: card.providerCardId, last4, status: card.issued ? 'issued' : 'pending' };
  },
  async cardStatus(providerCardId) {
    const data = record(await provider.card(providerCardId));
    const card = normalizeCard(data);
    const issue = str(data.issue_status);
    return {
      status: card.issued ? 'issued' : issue === 'failed' || issue === 'refunded' ? 'failed' : 'pending',
      last4: card.last4,
    };
  },
  async reloadCard(providerCardId, amountMicros, idempotencyKey) {
    assertWritesAllowed();
    // izipay minimum top-up is $5: a smaller one is a sure 400, refused before any I/O
    if (amountMicros < IZIPAY_MIN_TOPUP_MICROS) throw new ProviderError('not_sent', 'validation');
    const data = record(
      await provider.topup(
        providerCardId,
        JSON.stringify({
          amount: microsToDecimal(amountMicros),
          // BACKLOG 111: a per-card crypto invoice paid through Relay, never the izipay balance (sandbox: confirm path)
          pay_currency: izipaySandbox() ? 'balance' : PAY_CURRENCY[topupInvoiceNetwork()],
          network: cardSettings.topupNetwork,
        }),
        idempotencyKey,
      ),
    );
    const providerRef = identifier(data.topup_id ?? data.id);
    if (!providerRef) throw new ProviderError('unknown', 'invalid_response');
    const state = RELOAD_STATES[str(data.status)?.toLowerCase() ?? ''] ?? 'pending';
    refuseBalanceFunded(data, state === 'credited');
    const invoice =
      !izipaySandbox() && state === 'pending' ? liveInvoice(data, topupInvoiceNetwork()) : undefined;
    const supplier = supplierFeeFromResponse(data) ?? undefined;
    return { providerRef, state, ...(invoice ? { invoice } : {}), ...(supplier ? { supplier } : {}) };
  },
  async reloadStatus(providerRef) {
    try {
      const data = record(await provider.topupStatus(providerRef));
      return RELOAD_STATES[str(data.status)?.toLowerCase() ?? ''] ?? 'unknown';
    } catch {
      return 'unknown';
    }
  },
  async getCardBalance(providerCardId) {
    const card = normalizeCard(await provider.card(providerCardId));
    if (card.balance === null) throw new ProviderError('unknown', 'invalid_response');
    return { balanceMicros: decimalToUnits(card.balance, 6), at: new Date() };
  },
  // POST /cards/{id}/freeze|unfreeze (documented 2026-12-09; mocked in the sandbox). Hyvra also soft-freezes (R15).
  async freezeCard(providerCardId) {
    await provider.freeze(providerCardId);
    return 'frozen';
  },
  async unfreezeCard(providerCardId) {
    await provider.unfreeze(providerCardId);
    return 'active';
  },
  // POST /cards/{id}/return {amount:"all"}: card money back to the account balance, no fee
  async refundUnused(providerCardId) {
    await provider.returnFunds(providerCardId, JSON.stringify({ amount: 'all' }));
    return 'ok';
  },
  // GET /cards/{id}?live=1: card {number, cvv, exp_month, exp_year, exp "MM/YY"} (sandbox 2026-12-09)
  async cardDetails(providerCardId) {
    const card = record(record(await provider.card(providerCardId, true)).card);
    const digits = (v: unknown) => (typeof v === 'string' || typeof v === 'number' ? String(v) : '');
    const number = digits(card.number).replace(/[\s-]/g, '');
    const cvv = digits(card.cvv);
    const [mm = '', yy = ''] = digits(card.exp).split('/');
    const expMonth = (digits(card.exp_month) || mm).padStart(2, '0');
    let expYear = digits(card.exp_year) || yy;
    if (/^\d{2}$/.test(expYear)) expYear = `20${expYear}`;
    if (
      !/^\d{12,19}$/.test(number) ||
      !/^\d{3,4}$/.test(cvv) ||
      !/^(0[1-9]|1[0-2])$/.test(expMonth) ||
      !/^\d{4}$/.test(expYear)
    )
      throw new ProviderError('unknown', 'invalid_response');
    return { number, expMonth, expYear, cvv };
  },
  async cardOtp(providerCardId) {
    return normalizeCodes(await provider.otp(providerCardId));
  },
  async applePayCode(providerCardId) {
    return normalizeCodes(await provider.applePayCode(providerCardId));
  },
  async transactions(providerCardId, offset) {
    const data = await provider.transactions(providerCardId, offset);
    const rows = Array.isArray(data) ? data : ((record(data).transactions as unknown[]) ?? []);
    return (Array.isArray(rows) ? rows : [])
      .map((r) => normalizeTransaction(r))
      .filter((t): t is CardTxn => t !== null);
  },
};

let override: CardAdapter | undefined;
/** izipay when IZIPAY_MODE=live, mock otherwise. */
export function adapter(): CardAdapter {
  if (override) return override;
  return cardSettings.mode === 'live' ? izipayAdapter : mockAdapter;
}
/** Test hook. */
export function setAdapter(next: CardAdapter | undefined): void {
  override = next;
}
