import { getRedis } from '../../lib/redis';
import {
  type CardTxn,
  decimalToUnits,
  identifier,
  microsToDecimal,
  normalizeCard,
  normalizeInvoice,
  normalizeTransaction,
  record,
  type StoredInvoice,
  sha256,
  str,
} from './domain';
import { ProviderError, provider } from './provider';
import { assertWritesAllowed, cardSettings, providerScope } from './settings';

export type { CardTxn, StoredInvoice };
export type ReloadState = 'credited' | 'pending' | 'rejected';

/** Spec section 2 method list. izipay implements it over HTTPS; the mock implements it fully in Redis. */
export interface CardAdapter {
  readonly kind: 'mock' | 'izipay';
  createCard(
    accountId: string,
    idempotencyKey: string,
  ): Promise<{ providerCardId: string; last4: string | null; status: 'issued' | 'pending' }>;
  /** Issue state of a card created as pending (izipay live: paid_pending_issue, then issued 30-90 s later). */
  cardStatus?(
    providerCardId: string,
  ): Promise<{ status: 'issued' | 'pending' | 'failed'; last4: string | null }>;
  reloadCard(
    providerCardId: string,
    amountMicros: bigint,
    idempotencyKey: string,
  ): Promise<{ providerRef: string; state: ReloadState; invoice?: StoredInvoice }>;
  reloadStatus(providerRef: string): Promise<ReloadState | 'unknown'>;
  getCardBalance(providerCardId: string): Promise<{ balanceMicros: bigint; at: Date }>;
  freezeCard(providerCardId: string): Promise<'frozen' | 'unsupported'>;
  unfreezeCard(providerCardId: string): Promise<'active' | 'unsupported'>;
  /** Never stored; the API answers it with `cache-control: no-store`. */
  cardSecrets(providerCardId: string): Promise<{ hostedUrl?: string; encrypted?: string }>;
  /** Feeds card_txns. */
  transactions(providerCardId: string, offset: number): Promise<CardTxn[]>;
  refundUnused?(providerCardId: string): Promise<'ok' | 'unsupported'>;
}

// ---------------------------------------------------------------- mock (default until BACKLOG 7 is answered)

/** Test controls for the mock supplier (in-process only). */
export const mockControl = {
  /** State the next new reload gets; then it resets to 'credited'. */
  nextReloadState: 'credited' as ReloadState,
  freezeSupported: true,
  /** Count of real credits applied (one per idempotency key), for the crash-resume test. */
  credits: 0,
  reset() {
    this.nextReloadState = 'credited';
    this.freezeSupported = true;
    this.credits = 0;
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
  card.balance = (BigInt(card.balance) + BigInt(r.amount)).toString();
  await redis.set(mk('card', r.card), JSON.stringify(card));
  const txn = {
    transaction_id: `rl_${r.providerRef}`,
    amount: microsToDecimal(BigInt(r.amount)),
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
  async createCard(_accountId, idempotencyKey) {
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
      return { providerRef: r.providerRef, state: r.state };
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
    return { providerRef: r.providerRef, state };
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
  async cardSecrets(providerCardId) {
    await mockCard(providerCardId);
    // a hosted reveal page: the backend never sees a card number or CVV
    return { hostedUrl: `https://cards.mock.invalid/reveal/${providerCardId}` };
  },
  async transactions(providerCardId, offset) {
    const raw = await getRedis().lrange(mk('txns', providerCardId), offset, offset + 99);
    return raw.map((r) => normalizeTransaction(JSON.parse(r))).filter((t): t is CardTxn => t !== null);
  },
};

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

export const izipayAdapter: CardAdapter = {
  kind: 'izipay',
  async createCard(_accountId, idempotencyKey) {
    assertWritesAllowed();
    // izipay requires cardholder_email; refuse before any I/O rather than spend a 400 (and a daily slot)
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(cardSettings.cardholderEmail))
      throw new ProviderError('not_sent', 'validation');
    const data = await provider.issue(
      JSON.stringify({
        cardholder_email: cardSettings.cardholderEmail,
        card_type: cardSettings.cardType,
        client_card_ref: idempotencyKey,
        // paid from the account balance (the float): no per-card crypto invoice
        pay_currency: 'balance',
      }),
      idempotencyKey,
    );
    const card = normalizeCard(data);
    if (!card.providerCardId) throw new ProviderError('unknown', 'invalid_response');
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
          pay_currency: 'balance',
          network: cardSettings.topupNetwork,
        }),
        idempotencyKey,
      ),
    );
    const providerRef = identifier(data.topup_id ?? data.id);
    if (!providerRef) throw new ProviderError('unknown', 'invalid_response');
    const state = RELOAD_STATES[str(data.status)?.toLowerCase() ?? ''] ?? 'pending';
    const invoice = normalizeInvoice(data.invoice ?? data) ?? undefined;
    return { providerRef, state, ...(invoice ? { invoice } : {}) };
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
  async cardSecrets(providerCardId) {
    const data = record(await provider.card(providerCardId, true));
    const url = str(data.reveal_url, 2048);
    return url?.startsWith('https://') ? { hostedUrl: url } : {};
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
