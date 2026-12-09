import { createHash, createHmac, timingSafeEqual } from 'node:crypto';

// Pure helpers for supplier payloads (ported from the base project's cards/domain.ts; cents became micros).

export const record = (value: unknown): Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
export const str = (value: unknown, max = 256): string | null =>
  typeof value === 'string' && value.length > 0 && value.length <= max ? value : null;
export const identifier = (value: unknown): string | null => {
  const text = typeof value === 'number' && Number.isSafeInteger(value) ? String(value) : str(value, 128);
  return text && /^[A-Za-z0-9_-]+$/.test(text) ? text : null;
};
export const sha256 = (value: string | Buffer) => createHash('sha256').update(value).digest('hex');

/** Canonical non-negative (or signed) decimal text, or null. Never goes through floats. */
export function decimal(value: unknown, signed = false): string | null {
  if (typeof value === 'number' && (!Number.isFinite(value) || Math.abs(value) > Number.MAX_SAFE_INTEGER))
    return null;
  const text = typeof value === 'number' ? String(value) : value;
  if (
    typeof text !== 'string' ||
    !(signed ? /^-?\d{1,20}(\.\d{1,18})?$/ : /^\d{1,20}(\.\d{1,18})?$/).test(text)
  ) {
    return null;
  }
  const [integer = '0', fraction = ''] = text.split('.');
  const trimmed = fraction.replace(/0+$/, '');
  return integer.replace(/^(-?)0+(?=\d)/, '$1') + (trimmed ? `.${trimmed}` : '');
}

/** Unsigned decimal text -> integer units at `decimals`, rounding UP when there are extra digits. */
export function decimalToUnits(text: string, decimals: number): bigint {
  const [whole = '0', fraction = ''] = text.replace(/^-/, '').split('.');
  const kept = fraction.slice(0, decimals).padEnd(decimals, '0');
  let units = BigInt(whole) * 10n ** BigInt(decimals) + BigInt(kept || '0');
  if (/[1-9]/.test(fraction.slice(decimals))) units += 1n;
  return units;
}
export const microsToDecimal = (micros: bigint) =>
  `${micros / 1_000_000n}.${(micros % 1_000_000n).toString().padStart(6, '0')}`;

export function iso(value: unknown): string | null {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}[T ]/.test(value)) return null;
  const date = new Date(value.includes('T') ? value : `${value.replace(' ', 'T')}Z`);
  return Number.isFinite(date.getTime()) ? date.toISOString() : null;
}

export function signRequest(
  secret: string,
  timestamp: string,
  method: string,
  path: string,
  body: string,
): string {
  return createHmac('sha256', secret).update(`${timestamp}\n${method}\n${path}\n${body}`).digest('hex');
}
/** HMAC-SHA256 of the raw body, compared in constant time. */
export function verifyWebhook(secret: string, body: Buffer, signature: unknown): boolean {
  if (!secret || typeof signature !== 'string' || !/^[a-f0-9]{64}$/i.test(signature)) return false;
  const expected = createHmac('sha256', secret).update(body).digest();
  return timingSafeEqual(expected, Buffer.from(signature, 'hex'));
}
export const signWebhook = (secret: string, body: string | Buffer) =>
  createHmac('sha256', secret).update(body).digest('hex');

/** Preserves JSON number lexemes as strings so amounts never round through IEEE754. */
export function parseProviderJson(raw: string): unknown {
  return JSON.parse(
    raw.replace(/"(?:[^"\\]|\\.)*"|-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?/g, (token) =>
      token.startsWith('"') ? token : JSON.stringify(token),
    ),
  );
}

/** izipay pay_currency per invoice network (the base project's PAY_CURRENCY; BACKLOG 111). */
export const PAY_CURRENCY = { bsc: 'usdtbsc', tron: 'usdttrc20' } as const;
export type InvoiceNetwork = keyof typeof PAY_CURRENCY;
const NETWORK_ALIASES: Record<InvoiceNetwork, string[]> = {
  tron: ['tron', 'trc20', 'trx'],
  bsc: ['bsc', 'bep20', 'bnb', 'bnbsmartchain', 'binancesmartchain', 'bnbchain'],
};
const CURRENCY_ALIASES: Record<InvoiceNetwork, string[]> = {
  tron: ['usdttrc20', 'usdttron', 'usdt'],
  bsc: ['usdtbsc', 'usdtbep20', 'usdt'],
};
const code = (v: string) => v.toLowerCase().replace(/[^a-z0-9]/g, '');

/**
 * A per-card izipay crypto invoice (BACKLOG 111), paid through Relay from Elysium USDC. Stored with the operation and
 * never regenerated.
 */
export type StoredInvoice = {
  paymentId: string;
  payAddress: string;
  payAmount: string;
  payCurrency: string;
  network: InvoiceNetwork;
  /** ISO time; null when izipay did not say (then the payer refuses: it cannot prove the invoice is still open). */
  expiresAt: string | null;
};

/**
 * Reads the invoice of an issue or top-up answer ({payment:{...}} or flat). Null when any field is missing; throws when
 * izipay answers another network or currency than requested (an address for one chain is never paid on another).
 */
export function normalizeInvoice(value: unknown, network: InvoiceNetwork): StoredInvoice | null {
  const root = record(value);
  const nested = record(root.payment ?? root.invoice);
  const data = Object.keys(nested).length ? nested : root;
  const currency = str(data.pay_currency, 32);
  const providerNetwork = str(data.network, 32);
  if (
    (currency && !CURRENCY_ALIASES[network].includes(code(currency))) ||
    (providerNetwork && !NETWORK_ALIASES[network].includes(code(providerNetwork)))
  )
    throw new Error('Invoice network mismatch');
  const paymentId = identifier(data.payment_id ?? root.payment_id);
  const payAddress = str(data.deposit_address ?? data.pay_address, 128);
  const payAmount = decimal(data.pay_amount);
  if (!currency || !paymentId || !payAddress || !payAmount) return null;
  const okAddress =
    network === 'bsc'
      ? /^0x[0-9a-fA-F]{40}$/.test(payAddress)
      : /^T[1-9A-HJ-NP-Za-km-z]{33}$/.test(payAddress);
  if (!okAddress) throw new Error('Invoice address is not a valid address for its network');
  return {
    paymentId,
    payAddress,
    payAmount,
    payCurrency: PAY_CURRENCY[network],
    network,
    expiresAt: iso(data.expires_at ?? root.expires_at),
  };
}

export function normalizeCard(value: unknown) {
  const data = record(value);
  const card = record(data.card);
  const issue = str(data.issue_status);
  const last4 = str(card.last4 ?? data.last4);
  return {
    providerCardId: identifier(data.card_id),
    issued: issue === 'issued',
    last4: last4 && /^\d{4}$/.test(last4) ? last4 : null,
    balance: decimal(card.balance ?? data.balance),
  };
}

export type CardTxn = {
  providerTxnId: string;
  /** Micros of `currency`, always positive; `direction` gives the sign. */
  amountMicros: bigint;
  direction: 'credit' | 'debit';
  currency: string;
  mcc: string | null;
  merchant: string | null;
  status: string;
  at: Date;
};

export function normalizeTransaction(value: unknown): CardTxn | null {
  const data = record(value);
  const providerTxnId = identifier(data.transaction_id ?? data.id);
  const amount = decimal(data.amount, true);
  const occurredAt = iso(data.occurred_at ?? data.date ?? data.created_at);
  const currency = str(data.currency, 8);
  if (!providerTxnId || amount === null || !occurredAt || !currency || !/^[A-Z]{3}$/.test(currency))
    return null;
  const rawStatus = str(data.status)?.toLowerCase();
  const status =
    rawStatus &&
    ['pending', 'success', 'failed', 'reversed', 'settled', 'completed', 'declined'].includes(rawStatus)
      ? rawStatus
      : 'unknown';
  const mcc = str(data.mcc, 4);
  return {
    providerTxnId,
    amountMicros: decimalToUnits(amount, 6),
    direction: typeof data.is_credit === 'boolean' && data.is_credit ? 'credit' : 'debit',
    currency,
    mcc: mcc && /^\d{4}$/.test(mcc) ? mcc : null,
    merchant: str(data.merchant, 200),
    status,
    at: new Date(occurredAt),
  };
}

/** The documented izipay events (2026-12-09). Anything else is stored as a redacted shape only. */
export const handledEventTypes = [
  'card.paid',
  'card.issued',
  'card.failed',
  'card.returned',
  'topup.completed',
  'topup.paid',
  'topup.failed',
  'balance.credited',
  'card.otp',
  'card.transaction',
];

/** Redacted structure of an undocumented event: field names with type/length/class only. */
export function eventShape(value: unknown, depth = 0): unknown {
  if (value === null) return 'null';
  if (Array.isArray(value)) {
    return depth >= 4
      ? `array(${value.length})`
      : [`array(${value.length})`, ...value.slice(0, 1).map((v) => eventShape(v, depth + 1))];
  }
  if (typeof value === 'object') {
    if (depth >= 4) return 'object';
    return Object.fromEntries(
      Object.entries(value)
        .slice(0, 40)
        .map(([k, v]) => [/^[A-Za-z0-9_.-]{1,40}$/.test(k) ? k : '?', eventShape(v, depth + 1)]),
    );
  }
  if (typeof value !== 'string') return typeof value;
  const kind = /^\d+$/.test(value) ? 'digits' : /^[A-Za-z0-9]+$/.test(value) ? 'alnum' : 'text';
  return `string(${value.length},${kind})`;
}

/** Top-level `created` is unix seconds; anything else is no event time. */
export function eventTime(root: Record<string, unknown>): string | null {
  const created = root.created;
  const seconds =
    typeof created === 'number'
      ? created
      : typeof created === 'string' && /^\d{1,12}(\.\d+)?$/.test(created)
        ? Number(created)
        : Number.NaN;
  if (!Number.isFinite(seconds) || seconds <= 0) return null;
  return new Date(Math.round(seconds * 1000)).toISOString();
}

/** Allowlisted payload for the webhook inbox: ids only, never card numbers, CVV or OTP codes. */
export function sanitizeEvent(value: unknown) {
  const root = record(value);
  const data = record(root.data);
  const eventId = identifier(root.id);
  const type = str(root.type, 80);
  if (!eventId || !type || !/^[a-z][a-z0-9_.]+$/.test(type)) throw new Error('Invalid event');
  const payload: Record<string, unknown> = {};
  for (const k of ['card_id', 'client_card_ref', 'payment_id', 'topup_id', 'transaction_id']) {
    const id = identifier(data[k]);
    if (id) payload[k] = id;
  }
  if (!handledEventTypes.includes(type)) payload.shape = eventShape(root);
  return { eventId, type, eventAt: eventTime(root), payload };
}

/** 13 to 19 digit runs not inside a longer token: the shape of a card number (R14 guard). */
export const PAN_SHAPED = /(?<![0-9A-Za-z])\d{13,19}(?![0-9A-Za-z])/;
