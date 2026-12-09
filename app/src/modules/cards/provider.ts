import { config } from '../../config';
import { getRedis } from '../../lib/redis';
import { identifier, parseProviderJson, record, sha256, signRequest } from './domain';
import { assertWritesAllowed, cardSettings, providerScope, unavailable } from './settings';

// Live izipay HTTP client (ported from the base project's cards/provider.ts). Never called in tests: the live
// adapter is reached only with IZIPAY_MODE=live, and every mutation is refused before any I/O while writes are off.

/** `not_sent` = nothing left this process; `rejected` = 4xx; `unknown` = outcome unknowable (429/5xx/timeout). */
export class ProviderError extends Error {
  constructor(
    public readonly outcome: 'not_sent' | 'rejected' | 'unknown',
    public readonly reason: 'rate' | 'validation' | 'unavailable' | 'invalid_response' = 'unavailable',
    /** izipay `error.code` (upper snake case only; never the message or details). */
    public readonly code?: string,
  ) {
    super(`Card provider ${reason}${code ? ` ${code}` : ''}`);
  }
}

/** Reads `{"success":false,"error":{"code"}}` from a bounded error body; anything else is no code. */
async function errorCode(response: Response): Promise<string | undefined> {
  try {
    const envelope = record(JSON.parse(await readLimited(response, 16 * 1024)));
    const code = record(envelope.error).code;
    return typeof code === 'string' && /^[A-Z][A-Z0-9_]{1,63}$/.test(code) ? code : undefined;
  } catch {
    return undefined;
  }
}

/** Codes where izipay did not and will not act on this request (safe to refund the order). */
const REJECTED_CODES = new Set(['DAILY_LIMIT_REACHED', 'CARD_TYPE_UNAVAILABLE', 'CARD_NOT_READY']);
/** Codes where an earlier request with this key may still complete: never treat as rejected, never re-key. */
const IN_FLIGHT_CODES = new Set(['DUPLICATE_REQUEST', 'TOPUP_PENDING_REVIEW']);

const redisPrefix = () => `cards:provider:${providerScope()}`;

const rateScript = `
local blocked = redis.call('EXISTS', KEYS[2])
if blocked == 1 then return 0 end
local time = redis.call('TIME')
local now = tonumber(time[1]) * 1000 + math.floor(tonumber(time[2]) / 1000)
redis.call('ZREMRANGEBYSCORE', KEYS[1], '-inf', now - 60000)
if redis.call('ZCARD', KEYS[1]) >= 24 then return 0 end
redis.call('ZADD', KEYS[1], now, ARGV[1])
redis.call('PEXPIRE', KEYS[1], 61000)
return 1`;

/** Local fork chain ids (anvil): the only chains on which a plain-http loopback provider is accepted. */
export const FORK_CHAIN_IDS: readonly number[] = [31337, 31338];
const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost']);

/**
 * Live mode talks to izipay over https only. BACKLOG 55: the one exception is the fork's izipay mock, plain http on
 * 127.0.0.1 or localhost, and only when NODE_ENV is not production AND the chain is a fork chain id.
 */
export function providerBaseAllowed(base: URL, env: { nodeEnv: string; chainId: number }): boolean {
  if (base.protocol === 'https:') return true;
  return (
    base.protocol === 'http:' &&
    LOOPBACK_HOSTS.has(base.hostname) &&
    env.nodeEnv !== 'production' &&
    FORK_CHAIN_IDS.includes(env.chainId)
  );
}

function endpoint(path: string): { url: string; signedPath: string } {
  const base = new URL(cardSettings.baseUrl || 'https://izipay.me/api/v1');
  const prefix = base.pathname.replace(/\/+$/, '') || '/api/v1';
  if (
    cardSettings.mode !== 'live' ||
    !providerBaseAllowed(base, { nodeEnv: config.NODE_ENV, chainId: config.CHAIN_ID })
  )
    throw new ProviderError('not_sent', 'invalid_response');
  return { url: `${base.origin}${prefix}${path}`, signedPath: `${prefix}${path}` };
}

async function readLimited(response: Response, max = 1024 * 1024): Promise<string> {
  const reader = response.body?.getReader();
  if (!reader) throw new ProviderError('unknown', 'invalid_response');
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const part = await reader.read();
    if (part.done) break;
    size += part.value.length;
    if (size > max) {
      await reader.cancel();
      throw new ProviderError('unknown', 'invalid_response');
    }
    chunks.push(part.value);
  }
  return Buffer.concat(chunks).toString('utf8');
}

async function request(
  method: 'GET' | 'POST',
  path: string,
  body = '',
  idempotencyKey?: string,
): Promise<unknown> {
  if (!cardSettings.apiKey || !cardSettings.apiSecret) throw unavailable();
  const redis = getRedis();
  const prefix = redisPrefix();
  let target: { url: string; signedPath: string };
  let timestamp: string;
  let signature: string;
  try {
    target = endpoint(path);
    const allowed = await redis.eval(
      rateScript,
      2,
      `${prefix}:budget`,
      `${prefix}:cooldown`,
      crypto.randomUUID(),
    );
    if (allowed !== 1) throw new ProviderError('not_sent', 'rate');
    // never send the same signature twice (the supplier accepts each signature once). The timestamp has 1 s
    // resolution, so an identical request (same balance read, same top-up amount) in the same second waits for the
    // next second and signs again instead of failing.
    for (let attempt = 0; ; attempt++) {
      timestamp = Math.floor(Date.now() / 1000).toString();
      signature = signRequest(cardSettings.apiSecret, timestamp, method, target.signedPath, body);
      if (await redis.set(`${prefix}:signature:${sha256(signature)}`, '1', 'EX', 305, 'NX')) break;
      if (attempt >= 2) throw new ProviderError('not_sent', 'rate');
      await new Promise((r) => setTimeout(r, 1005 - (Date.now() % 1000)));
    }
  } catch (error) {
    if (error instanceof ProviderError) throw error;
    throw new ProviderError('not_sent');
  }
  try {
    const response = await cardSettings.fetch(target.url, {
      method,
      body: method === 'POST' ? body : undefined,
      headers: {
        authorization: `Bearer ${cardSettings.apiKey}`,
        'content-type': 'application/json',
        'x-timestamp': timestamp,
        'x-signature': signature,
        ...(idempotencyKey ? { 'x-idempotency-key': idempotencyKey } : {}),
      },
      signal: AbortSignal.timeout(cardSettings.requestTimeoutMs),
      redirect: 'error',
    });
    if (!response.ok) {
      const code = await errorCode(response);
      if (response.status === 429) {
        // the per-day card cap is a business answer (nothing issued), not a per-minute throttle
        if (code === 'DAILY_LIMIT_REACHED') throw new ProviderError('rejected', 'rate', code);
        await redis.set(`${prefix}:cooldown`, '1', 'EX', 60).catch(() => {});
        throw new ProviderError('unknown', 'rate', code);
      }
      if (code && IN_FLIGHT_CODES.has(code)) throw new ProviderError('unknown', 'unavailable', code);
      const rejected =
        [400, 401, 403, 404, 409, 422].includes(response.status) || (!!code && REJECTED_CODES.has(code));
      throw new ProviderError(
        rejected ? 'rejected' : 'unknown',
        response.status === 400 || response.status === 422 ? 'validation' : 'unavailable',
        code,
      );
    }
    const envelope = record(parseProviderJson(await readLimited(response)));
    if (envelope.success !== true || !('data' in envelope))
      throw new ProviderError('unknown', 'invalid_response');
    return envelope.data;
  } catch (error) {
    if (error instanceof ProviderError) throw error;
    // never include fetch causes, raw response text, request bytes or secrets in errors
    throw new ProviderError('unknown');
  }
}

function cardPath(id: string): string {
  if (!identifier(id)) throw new ProviderError('not_sent', 'invalid_response');
  return `/cards/${id}`;
}

export const provider = {
  /** Mutations: refused before any I/O while live writes are off. */
  issue(rawBody: string, key: string) {
    assertWritesAllowed();
    return request('POST', '/cards/issue', rawBody, key);
  },
  topup(id: string, rawBody: string, key: string) {
    assertWritesAllowed();
    return request('POST', `${cardPath(id)}/topup`, rawBody, key);
  },
  topupStatus: (topupId: string) => {
    if (!identifier(topupId)) throw new ProviderError('not_sent', 'invalid_response');
    return request('GET', `/topups/${topupId}`);
  },
  /** Freeze and unfreeze move no money: allowed while live writes are off (a user must always be able to freeze). */
  freeze(id: string) {
    return request('POST', `${cardPath(id)}/freeze`, '{}');
  },
  unfreeze(id: string) {
    return request('POST', `${cardPath(id)}/unfreeze`, '{}');
  },
  /** Moves card money back to the account balance (no fee). */
  returnFunds(id: string, rawBody: string) {
    assertWritesAllowed();
    return request('POST', `${cardPath(id)}/return`, rawBody);
  },
  /** Account balance (the float that pays `pay_currency: "balance"` issues and top-ups). */
  balance: () => request('GET', '/balance'),
  /** Sandbox-only helpers (/sandbox/fund, /sandbox/transaction, /sandbox/otp); refused unless the key is a test key. */
  sandbox(path: 'fund' | 'transaction' | 'otp', rawBody: string) {
    if (!cardSettings.apiKey.startsWith('izpk_test_')) throw new ProviderError('not_sent', 'validation');
    return request('POST', `/sandbox/${path}`, rawBody);
  },
  card: (id: string, live = false) => request('GET', cardPath(id) + (live ? '?live=1' : '')),
  cards: () => request('GET', '/cards?page=1&limit=20'),
  /** Latest card OTP (3DS / sign-in code izipay would email the cardholder). Never logged or stored. */
  otp: (id: string) => request('GET', `${cardPath(id)}/otp`),
  /** Apple Pay activation code (mastercard_applepay cards only). Never logged or stored. */
  applePayCode: (id: string) => request('GET', `${cardPath(id)}/apple-pay-code`),
  transactions: (id: string, offset: number) =>
    request('GET', `${cardPath(id)}/transactions?limit=100&offset=${Math.max(0, Math.floor(offset))}`),
};
