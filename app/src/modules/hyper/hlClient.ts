import { createDecipheriv } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { pbkdf2 } from '@noble/hashes/pbkdf2.js';
import { scrypt } from '@noble/hashes/scrypt.js';
import { sha256 } from '@noble/hashes/sha2.js';
import { keccak_256 } from '@noble/hashes/sha3.js';
import { type Address, getAddress, type Hex, isAddress, type LocalAccount, parseSignature } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { config, scrubSecretFromEnv, secrets } from '../../config';
import { AppError } from '../../lib/errors';

/**
 * Hyperliquid API client (free public API, no key). `usdSend` is a user-signed action (EIP-712 domain
 * HyperliquidSignTransaction v1): an approved API (agent) wallet cannot sign it for another destination (chain-facts
 * F29), so the signer is the rewards account's own key, loaded only from HL_REWARDS_KEYSTORE (R12).
 */
export interface HlClient {
  info<T>(body: object): Promise<T>;
  usdSend(p: {
    destination: Address;
    amountUsd: string;
    nonceMs: number;
  }): Promise<{ status: 'ok' | 'err'; response: unknown }>;
  /**
   * SR-L5: the rewards account's send of `amountUsd` USDC to `destination` for the delivery nonced `nonceMs`: a
   * `send` delta must carry that nonce (the delivery id), an `internalTransfer` (no nonce, F30) must match amount,
   * token and the time window. Hashes in `exclude` (already credited to another delivery row) are skipped.
   */
  findSend(
    nonceMs: number,
    destination: Address,
    amountUsd: string,
    exclude?: readonly string[],
  ): Promise<{ hash: Hex } | null>;
}

/** Network timeout, 5xx or unreadable body: the send may or may not have happened (R4: findSend before any retry). */
export class HlUnclearError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'HlUnclearError';
  }
}

export const HL_NETWORKS = {
  mainnet: { url: 'https://api.hyperliquid.xyz', chain: 'Mainnet', signatureChainId: '0xa4b1' },
  testnet: { url: 'https://api.hyperliquid-testnet.xyz', chain: 'Testnet', signatureChainId: '0x66eee' },
} as const;
export type HlNetwork = keyof typeof HL_NETWORKS;

// ------------------------------------------------------------------ amounts (R7)

const MICROS = 1_000_000n;

/** Micros -> HyperCore decimal string with at most `decimals` places, never rounded up; the cut part is returned. */
export function formatUsd(micros: bigint, decimals = 6): { amount: string; remainder: bigint } {
  if (micros < 0n) throw new AppError('VALIDATION', 'negative amount');
  if (!Number.isInteger(decimals) || decimals < 0 || decimals > 6)
    throw new AppError('VALIDATION', 'bad decimals');
  const step = 10n ** BigInt(6 - decimals);
  const kept = micros - (micros % step);
  const whole = kept / MICROS;
  const frac = (kept % MICROS).toString().padStart(6, '0').slice(0, decimals).replace(/0+$/, '');
  return { amount: frac ? `${whole}.${frac}` : `${whole}`, remainder: micros - kept };
}

/** HyperCore decimal string -> micros (exact; more than 6 decimals refused). */
export function parseUsd(s: string): bigint {
  const m = /^(\d+)(?:\.(\d{1,6}))?$/.exec(s);
  if (!m) throw new AppError('VALIDATION', `bad usd amount: ${s}`);
  return BigInt(m[1] as string) * MICROS + BigInt((m[2] ?? '').padEnd(6, '0') || '0');
}

// ------------------------------------------------------------------ signing

export const USD_SEND_TYPES = {
  'HyperliquidTransaction:UsdSend': [
    { name: 'hyperliquidChain', type: 'string' },
    { name: 'destination', type: 'string' },
    { name: 'amount', type: 'string' },
    { name: 'time', type: 'uint64' },
  ],
} as const;

export function usdSendAction(net: HlNetwork, destination: Address, amount: string, nonceMs: number) {
  const n = HL_NETWORKS[net];
  return {
    type: 'usdSend',
    signatureChainId: n.signatureChainId,
    hyperliquidChain: n.chain,
    destination: destination.toLowerCase(),
    amount,
    time: nonceMs,
  };
}

export async function signUsdSend(
  signer: LocalAccount,
  action: ReturnType<typeof usdSendAction>,
): Promise<{ r: Hex; s: Hex; v: number }> {
  const sig = await signer.signTypedData({
    domain: {
      name: 'HyperliquidSignTransaction',
      version: '1',
      chainId: Number.parseInt(action.signatureChainId, 16),
      verifyingContract: '0x0000000000000000000000000000000000000000',
    },
    types: USD_SEND_TYPES,
    primaryType: 'HyperliquidTransaction:UsdSend',
    message: {
      hyperliquidChain: action.hyperliquidChain,
      destination: action.destination,
      amount: action.amount,
      time: BigInt(action.time),
    },
  });
  const p = parseSignature(sig);
  return { r: p.r, s: p.s, v: Number(p.v ?? BigInt(27 + (p.yParity ?? 0))) };
}

// ------------------------------------------------------------------ rewards key (R12)

type Keystore = {
  address?: string;
  crypto?: KsCrypto;
  Crypto?: KsCrypto;
};
type KsCrypto = {
  cipher: string;
  ciphertext: string;
  cipherparams: { iv: string };
  kdf: 'scrypt' | 'pbkdf2';
  kdfparams: { dklen: number; salt: string; n?: number; r?: number; p?: number; c?: number; prf?: string };
  mac: string;
};

const unhex = (h: string) => Uint8Array.from(Buffer.from(h.replace(/^0x/, ''), 'hex'));

/** Web3 secret storage v3 (the format `cast wallet new` writes). Throws a fixed message: never the key or password. */
export function decryptKeystore(json: string, password: string): Hex {
  let ks: Keystore;
  try {
    ks = JSON.parse(json) as Keystore;
  } catch {
    throw new AppError('INTERNAL', 'HL rewards keystore is not valid JSON');
  }
  const c = ks.crypto ?? ks.Crypto;
  if (c?.cipher !== 'aes-128-ctr') throw new AppError('INTERNAL', 'HL rewards keystore cipher not supported');
  const pw = new TextEncoder().encode(password);
  const salt = unhex(c.kdfparams.salt);
  const dk =
    c.kdf === 'scrypt'
      ? scrypt(pw, salt, {
          N: c.kdfparams.n ?? 0,
          r: c.kdfparams.r ?? 0,
          p: c.kdfparams.p ?? 0,
          dkLen: c.kdfparams.dklen,
          maxmem: 2 ** 31,
        })
      : c.kdf === 'pbkdf2' && c.kdfparams.prf === 'hmac-sha256'
        ? pbkdf2(sha256, pw, salt, { c: c.kdfparams.c ?? 0, dkLen: c.kdfparams.dklen })
        : null;
  if (!dk) throw new AppError('INTERNAL', 'HL rewards keystore kdf not supported');
  const ct = unhex(c.ciphertext);
  const mac = keccak_256(new Uint8Array([...dk.slice(16, 32), ...ct]));
  if (Buffer.from(mac).toString('hex') !== c.mac.replace(/^0x/, '').toLowerCase())
    throw new AppError('INTERNAL', 'HL rewards keystore password is wrong');
  const d = createDecipheriv('aes-128-ctr', dk.slice(0, 16), unhex(c.cipherparams.iv));
  const key = Buffer.concat([d.update(ct), d.final()]);
  return `0x${key.toString('hex')}` as Hex;
}

/** Mutable copy for tests; production reads it once from the environment. */
export const hlSettings = {
  enabled: config.HYPERCORE_ROUTE_ENABLED,
  network: config.HL_NETWORK as HlNetwork,
  apiUrl: config.HL_API_URL,
  keystore: config.HL_REWARDS_KEYSTORE,
  rewardsAddress: config.HL_REWARDS_ADDRESS,
  usdDecimals: config.HL_USD_DECIMALS,
  timeoutMs: 10_000,
};

let password: string | null = secrets.HL_REWARDS_KEYSTORE_PASSWORD;
// R12: the password lives only in this closure; drop it from the process env so child processes and dumps lack it.
scrubSecretFromEnv('HL_REWARDS_KEYSTORE_PASSWORD');

/** Test hook: sets the password the next loadRewardsSigner() uses (on the box, systemd sets the env from /etc/hyvra/worker-keystore.env). */
export function setRewardsPassword(p: string | null): void {
  password = p;
}

/** R12: the rewards account signer, from HL_REWARDS_KEYSTORE only. Missing keystore or password refuses. */
export function loadRewardsSigner(): LocalAccount {
  if (!hlSettings.keystore) throw new AppError('INTERNAL', 'HL_REWARDS_KEYSTORE is not set');
  if (!password) throw new AppError('INTERNAL', 'HL rewards keystore password is not set');
  let json: string;
  try {
    json = readFileSync(hlSettings.keystore, 'utf8');
  } catch {
    throw new AppError('INTERNAL', 'HL rewards keystore cannot be read');
  }
  const account = privateKeyToAccount(decryptKeystore(json, password));
  if (hlSettings.rewardsAddress && getAddress(hlSettings.rewardsAddress) !== account.address)
    throw new AppError('INTERNAL', 'HL rewards keystore does not match HL_REWARDS_ADDRESS');
  return account;
}

// ------------------------------------------------------------------ client

type Fetch = (input: string, init?: RequestInit) => Promise<Response>;

type LedgerUpdate = {
  time: number;
  hash: Hex;
  delta: {
    type: string;
    user?: string;
    destination?: string;
    nonce?: number | null;
    usdc?: string;
    token?: string;
    amount?: string;
  };
};

/** A decimal string as an integer scaled by 1e18 (exact compare of "1", "1.0", "1.000000"); null if unreadable. */
function decimalE18(s: string | undefined): bigint | null {
  const m = /^(\d+)(?:\.(\d{1,18}))?$/.exec(s ?? '');
  if (!m) return null;
  return BigInt(m[1] as string) * 10n ** 18n + BigInt((m[2] ?? '').padEnd(18, '0'));
}

/** Ledger window findSend searches after a nonce (HyperCore blocks land well inside it). */
export const FIND_WINDOW_MS = 10 * 60_000;

export function createHlClient(opts: {
  network?: HlNetwork;
  /** Explicit base URL; else the HL_API_URL override (only when no network is named), else the network's URL. */
  baseUrl?: string;
  /** Rewards account (the `user` of ledger reads). */
  user: Address;
  signer?: LocalAccount;
  fetch?: Fetch;
  timeoutMs?: number;
}): HlClient {
  const net = opts.network ?? hlSettings.network;
  const base = (opts.baseUrl ?? (opts.network ? '' : hlSettings.apiUrl)) || HL_NETWORKS[net].url;
  const doFetch: Fetch = opts.fetch ?? ((u, i) => fetch(u, i));
  const timeoutMs = opts.timeoutMs ?? hlSettings.timeoutMs;

  async function post(path: '/info' | '/exchange', body: object): Promise<{ status: number; json: unknown }> {
    let res: Response;
    try {
      res = await doFetch(`${base}${path}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (err) {
      throw new HlUnclearError(`hyperliquid ${path} unreachable: ${(err as Error).name}`);
    }
    const text = await res.text().catch(() => '');
    let json: unknown = text;
    try {
      json = JSON.parse(text);
    } catch {
      // plain-text error bodies are kept as text
    }
    return { status: res.status, json };
  }

  const client: HlClient = {
    async info<T>(body: object): Promise<T> {
      const r = await post('/info', body);
      if (r.status !== 200) throw new HlUnclearError(`hyperliquid info ${r.status}`);
      return r.json as T;
    },
    async usdSend(p) {
      if (!opts.signer) throw new AppError('INTERNAL', 'no HyperCore signer');
      if (!isAddress(p.destination)) throw new AppError('VALIDATION', 'bad destination');
      parseUsd(p.amountUsd);
      const action = usdSendAction(net, p.destination, p.amountUsd, p.nonceMs);
      const signature = await signUsdSend(opts.signer, action);
      const r = await post('/exchange', { action, nonce: p.nonceMs, signature });
      if (r.status >= 500) throw new HlUnclearError(`hyperliquid exchange ${r.status}`);
      const b = r.json as { status?: string; response?: unknown };
      if (r.status === 200 && b?.status === 'ok') return { status: 'ok', response: b.response ?? null };
      return { status: 'err', response: b?.response ?? b ?? null };
    },
    async findSend(nonceMs, destination, amountUsd, exclude = []) {
      const rows = await client.info<LedgerUpdate[]>({
        type: 'userNonFundingLedgerUpdates',
        user: opts.user,
        startTime: nonceMs - 5_000,
        endTime: nonceMs + FIND_WINDOW_MS,
      });
      const me = opts.user.toLowerCase();
      const to = destination.toLowerCase();
      const skip = new Set(exclude.map((h) => h.toLowerCase()));
      const want = decimalE18(amountUsd);
      const list = (Array.isArray(rows) ? rows : []).slice().sort((a, b) => a.time - b.time);
      for (const u of list) {
        const d = u.delta;
        if (d.user?.toLowerCase() !== me || d.destination?.toLowerCase() !== to) continue;
        if (skip.has(u.hash.toLowerCase())) continue;
        if (u.time < nonceMs - 5_000 || u.time > nonceMs + FIND_WINDOW_MS) continue;
        // usdSend shows as internalTransfer (USDC perps, no nonce field; F30); newer sends carry the nonce and token
        if (d.type === 'send') {
          if (
            d.nonce === nonceMs &&
            (d.token ?? 'USDC') === 'USDC' &&
            decimalE18(d.amount ?? d.usdc) === want
          )
            return { hash: u.hash };
          continue;
        }
        if (d.type === 'internalTransfer' && decimalE18(d.usdc) === want) return { hash: u.hash };
      }
      return null;
    },
  };
  return client;
}

/** userRole "missing" = no HyperCore account yet: a usdSend there costs the sender the new-account fee (F30). */
export async function isNewHyperAccount(hl: HlClient, addr: Address): Promise<boolean> {
  const r = await hl.info<{ role?: string }>({ type: 'userRole', user: addr });
  return r?.role === 'missing';
}

/** Withdrawable perp USDC of `user` on HyperCore, in micros (truncated). */
export async function withdrawableMicros(hl: HlClient, user: Address): Promise<bigint> {
  const s = await hl.info<{ withdrawable?: string }>({ type: 'clearinghouseState', user });
  if (typeof s?.withdrawable !== 'string')
    throw new HlUnclearError('clearinghouseState without withdrawable');
  const [w, f = ''] = s.withdrawable.split('.');
  return parseUsd(`${w}${f ? `.${f.slice(0, 6)}` : ''}`);
}
