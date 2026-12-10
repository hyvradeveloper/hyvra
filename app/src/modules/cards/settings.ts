import { encodeAbiParameters, type Hex, keccak256 } from 'viem';
import { type CardholderEmail, config, secrets } from '../../config';
import { AppError } from '../../lib/errors';
import { logger } from '../../lib/logger';

/**
 * Mutable view of the card supplier configuration (ported from the base project's cards/settings.ts). Everything in
 * cards, card-webhooks and reload reads through this object (never `config` directly) so tests can flip modes.
 */
export const cardSettings = {
  mode: config.IZIPAY_MODE as 'mock' | 'live',
  liveWrites: config.IZIPAY_LIVE_WRITES,
  baseUrl: config.IZIPAY_BASE_URL,
  apiKey: secrets.IZIPAY_API_KEY,
  apiSecret: secrets.IZIPAY_API_SECRET,
  webhookSecret: secrets.IZIPAY_WEBHOOK_SECRET,
  accountRef: config.IZIPAY_ACCOUNT_REF,
  cardholderEmail: config.IZIPAY_CARDHOLDER_EMAIL,
  /** Issue fee design 8: the email pool (the list, or the single email as a list of one). */
  cardholderEmails: [...config.IZIPAY_CARDHOLDER_EMAILS] as CardholderEmail[],
  cardsPerEmail: config.IZIPAY_CARDS_PER_EMAIL as number,
  cardType: config.IZIPAY_CARD_TYPE as string,
  cardTypes: [...config.IZIPAY_CARD_TYPES] as string[],
  topupFeeBps: config.IZIPAY_TOPUP_FEE_BPS,
  topupNetwork: config.IZIPAY_TOPUP_NETWORK as string,
  requestTimeoutMs: 12_000,
  nodeEnv: config.NODE_ENV as string,
  syncMaxPerPass: config.CARD_SYNC_MAX_PER_PASS,
  issueFeeMicros: config.IZIPAY_ISSUE_FEE_MICROS as bigint,
  /** BACKLOG 111: Relay price-move headroom shown inside the reload quote's Relay fee line. */
  relayHeadroomMicros: config.RELAY_PAY_HEADROOM_MICROS as bigint,
  relayIssueMaxFeeMicros: config.RELAY_ISSUE_MAX_FEE_MICROS as bigint,
  /** F7 kept as a count: card issue payments opened per UTC day (CARD_ISSUE_DAILY_BUDGET_MICROS is no longer read). */
  issueDailyMax: config.CARD_ISSUE_DAILY_MAX as number,
  /** Issue fee design 3: open unpaid issue invoices across all accounts before new cards pause. */
  maxUnpaidInvoices: config.CARD_MAX_UNPAID_INVOICES as number,
  /** Issue attempts one account may open per UTC day (expired included). */
  issueAccountDailyMax: config.CARD_ISSUE_ACCOUNT_DAILY_MAX as number,
  /** Least time (s) an invoice must have left for a pay build. */
  payMinInvoiceLeftSec: config.CARD_PAY_MIN_INVOICE_LEFT_SEC as number,
  /** A paid row (deposited or processing) older than this (s) goes to review. */
  payReviewGraceSec: config.CARD_PAY_REVIEW_GRACE_SEC as number,
  relayTopupMaxFeeMicros: config.RELAY_TOPUP_MAX_FEE_MICROS as bigint,
  relayTopupMaxFeeBps: config.RELAY_TOPUP_MAX_FEE_BPS as number,
  directFeeEnabled: config.CARD_DIRECT_FEE_ENABLED as boolean,
  /** The only network door of the live adapter (tests replace it to prove no I/O happens). */
  fetch: (url: string, init: RequestInit): Promise<Response> => fetch(url, init),
};

/**
 * BACKLOG 111: a sandbox key (izpk_test_) cannot be paid with real crypto, so the sandbox keeps its own confirm path
 * (pay_currency "balance" funded by POST /sandbox/fund, fake money). Decided by the key alone, never as a fallback: a live
 * key always asks for a per-card crypto invoice and pays it through Relay.
 */
export const izipaySandbox = () => cardSettings.apiKey.startsWith('izpk_test_');

export const providerScope = () => `izipay:${cardSettings.mode}:${cardSettings.accountRef}`;
export const liveWritesBlocked = () => cardSettings.mode === 'live' && !cardSettings.liveWrites;
/** Mock mode is a stand-in supplier: in production it never moves user money (the filler skips, orders refund). */
export const mockInProduction = () => cardSettings.mode === 'mock' && cardSettings.nodeEnv === 'production';
/**
 * F4 + F26 (move2 review): a sandbox key (izpk_test_) in production is paid from fake balance while real escrow orders
 * would fill. Config refuses it at boot; this is the same rule at run time, so card issue and the filler (reload lane)
 * skip like mockInProduction.
 */
export const sandboxInProduction = () => izipaySandbox() && cardSettings.nodeEnv === 'production';

/** cardRef = keccak256(abi.encode("hyvra.card", providerScope, providerCardId)); bound on ReloadEscrow per account. */
export function cardRefOf(providerCardId: string, scope = providerScope()): Hex {
  return keccak256(
    encodeAbiParameters(
      [{ type: 'string' }, { type: 'string' }, { type: 'string' }],
      ['hyvra.card', scope, providerCardId],
    ),
  );
}

let modeLogged = false;
/** One startup line per process. */
export function logProviderMode(): void {
  if (modeLogged) return;
  modeLogged = true;
  const live = izipaySandbox() ? 'izipay live (SANDBOX key)' : 'izipay live';
  const line =
    cardSettings.mode === 'mock'
      ? 'izipay mock'
      : cardSettings.liveWrites
        ? `${live}, writes enabled`
        : `${live}, writes disabled`;
  if (mockInProduction())
    logger.warn('izipay mock in production: the filler never fills, every reload refunds');
  else if (cardSettings.mode === 'live' && sandboxInProduction())
    logger.error('izipay sandbox key in production: card issue is refused and the filler must skip');
  else logger.info(line);
}

export function liveWritesDisabledError(): AppError {
  return new AppError(
    'LIVE_WRITES_DISABLED',
    'Card issuing and reloads are disabled in this environment (IZIPAY_LIVE_WRITES=false).',
    409,
  );
}

/** Refuses a mutating supplier call in live mode while writes are off. Runs before any I/O. */
export function assertWritesAllowed(): void {
  if (liveWritesBlocked()) throw liveWritesDisabledError();
}

export const unavailable = () =>
  new AppError('UPSTREAM_UNAVAILABLE', 'Cards are temporarily unavailable.', 503);

export const FROZEN_MESSAGE = 'Reloads are paused for this card';
