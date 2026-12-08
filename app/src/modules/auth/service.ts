import { createHash, randomBytes } from 'node:crypto';
import { and, eq, gt, lt, or } from 'drizzle-orm';
import { type Address, getAddress, type Hex, isAddress, verifyMessage } from 'viem';
import { parseSiweMessage } from 'viem/siwe';
import { config } from '../../config';
import { db as defaultDb } from '../../db/client';
import { accounts, passkeys, sessions } from '../../db/schema';
import type { Db } from '../../db/types';
import { AppError } from '../../lib/errors';
import { logger } from '../../lib/logger';
import { getRedis } from '../../lib/redis';
import { credentialOf } from '../accounts/service';
import {
  type AuthenticationResponseJSON,
  assertionOptions,
  challengeOf,
  uncompressedKey,
  verifyAssertion,
} from '../accounts/webauthn';
import {
  adminSet,
  FRESH_MS,
  LOGIN_CHALLENGE_TTL_S,
  SESSION_COOKIE,
  SESSION_SECONDS,
  SIWE_NONCE_TTL_S,
  SIWE_STATEMENT,
  settings,
} from './constants';

/** Database handle; tests swap it for the throwaway test database. */
export const authDb: { db: Db } = { db: defaultDb };

export const sha256Hex = (s: string): string => createHash('sha256').update(s).digest('hex');

// ---------- passkey login ----------

const loginKey = (challenge: string) => `auth:login:${challenge}`;

/** Options for navigator.credentials.get. The challenge is stored for 300 s and can be used once. */
export async function loginOptions(address?: string) {
  let ids: string[] = [];
  if (address) {
    const rows = await authDb.db
      .select({ id: passkeys.credentialId })
      .from(passkeys)
      .where(eq(passkeys.address, address.toLowerCase()));
    ids = rows.map((r) => r.id);
  }
  const options = await assertionOptions(ids, config.WEBAUTHN_RP_ID);
  await getRedis().set(loginKey(options.challenge), '1', 'EX', LOGIN_CHALLENGE_TTL_S);
  return options;
}

async function consumeLoginChallenge(challenge: string): Promise<boolean> {
  if (!/^[A-Za-z0-9_-]{16,128}$/.test(challenge)) return false;
  return (await getRedis().getdel(loginKey(challenge))) === '1';
}

/** Creates the spec `accounts` row for a passkey account (same id as the passkey row). Idempotent. */
export async function ensureAccountRow(row: typeof passkeys.$inferSelect): Promise<void> {
  await authDb.db
    .insert(accounts)
    .values({
      id: row.id,
      address: row.address.toLowerCase() as Hex,
      devicePubkey: uncompressedKey(credentialOf(row)),
    })
    .onConflictDoNothing();
}

/**
 * R10: the assertion must answer a challenge we issued (single use, consumed before verification), verify against the
 * stored passkey, and move the signature counter forward (when either counter is non-zero).
 */
export async function loginWithPasskey(
  assertion: AuthenticationResponseJSON,
): Promise<{ accountId: string; address: Address }> {
  const challenge = challengeOf(assertion);
  if (!(await consumeLoginChallenge(challenge)))
    throw new AppError('UNAUTHENTICATED', 'This sign-in request expired or was already used. Start again.');
  const [row] = await authDb.db.select().from(passkeys).where(eq(passkeys.credentialId, assertion.id));
  if (!row) throw new AppError('UNAUTHENTICATED', 'This passkey is not registered.');
  let counter: number;
  try {
    ({ counter } = await verifyAssertion(assertion, credentialOf(row), {
      challenge,
      origin: config.WEBAUTHN_ORIGINS,
      rpId: config.WEBAUTHN_RP_ID,
    }));
  } catch (err) {
    if (err instanceof AppError)
      throw new AppError('UNAUTHENTICATED', 'The passkey signature did not verify.');
    throw err;
  }
  if ((counter !== 0 || row.counter !== 0) && counter <= row.counter) {
    logger.warn({ accountId: row.id }, 'passkey counter did not increase (cloned authenticator?)');
    throw new AppError('UNAUTHENTICATED', 'The passkey signature did not verify.');
  }
  // conditional update: two logins racing with the same counter cannot both pass
  const moved = await authDb.db
    .update(passkeys)
    .set({ counter })
    .where(and(eq(passkeys.id, row.id), or(lt(passkeys.counter, counter), eq(passkeys.counter, 0))))
    .returning({ id: passkeys.id });
  if (moved.length === 0) throw new AppError('UNAUTHENTICATED', 'The passkey signature did not verify.');
  await ensureAccountRow(row);
  return { accountId: row.id, address: getAddress(row.address) };
}

// ---------- sessions ----------

export type SessionRow = typeof sessions.$inferSelect;

export async function createSession(
  input: { kind: 'user' | 'admin'; accountId: string | null; address: string; fresh: boolean },
  meta: { userAgent?: string | null; ipHash?: string | null; replaces?: string | null } = {},
  now = new Date(),
): Promise<{ token: string; expiresAt: Date }> {
  const token = randomBytes(32).toString('base64url');
  const expiresAt = new Date(now.getTime() + SESSION_SECONDS * 1000);
  await authDb.db.transaction(async (tx) => {
    // rotation: the session this browser held before is revoked
    if (meta.replaces) await tx.delete(sessions).where(eq(sessions.tokenHash, sha256Hex(meta.replaces)));
    await tx.insert(sessions).values({
      kind: input.kind,
      accountId: input.accountId,
      address: input.address.toLowerCase(),
      tokenHash: sha256Hex(token),
      createdAt: now,
      expiresAt,
      freshUntil: input.fresh ? new Date(now.getTime() + FRESH_MS) : null,
      userAgent: meta.userAgent?.slice(0, 500) ?? null,
      ipHash: meta.ipHash ?? null,
    });
  });
  return { token, expiresAt };
}

/** The live session for a cookie token, or null (unknown, expired, or an admin no longer listed). */
export async function loadSession(token: string | null, now = new Date()) {
  if (!token || !/^[A-Za-z0-9_-]{20,128}$/.test(token)) return null;
  const [row] = await authDb.db
    .select()
    .from(sessions)
    .where(and(eq(sessions.tokenHash, sha256Hex(token)), gt(sessions.expiresAt, now)));
  if (!row) return null;
  if (row.kind === 'admin' && !adminSet().has(row.address)) return null;
  return {
    id: row.id,
    kind: row.kind as 'user' | 'admin',
    accountId: row.accountId ?? '',
    address: getAddress(row.address),
    fresh: !!row.freshUntil && row.freshUntil.getTime() > now.getTime(),
  };
}

export async function revokeSession(token: string | null): Promise<void> {
  if (!token) return;
  await authDb.db.delete(sessions).where(eq(sessions.tokenHash, sha256Hex(token)));
}

/** R11: httpOnly, SameSite=Lax, Secure when COOKIE_SECURE, 12 h. */
export function sessionCookie(token: string): string {
  return [
    `${SESSION_COOKIE}=${token}`,
    'Path=/',
    'HttpOnly',
    'SameSite=Lax',
    `Max-Age=${SESSION_SECONDS}`,
    ...(settings.cookieSecure ? ['Secure'] : []),
  ].join('; ');
}

export function clearedCookie(): string {
  return [
    `${SESSION_COOKIE}=`,
    'Path=/',
    'HttpOnly',
    'SameSite=Lax',
    'Max-Age=0',
    ...(settings.cookieSecure ? ['Secure'] : []),
  ].join('; ');
}

export function tokenFromCookie(header: string | null | undefined): string | null {
  if (!header) return null;
  for (const part of header.split(';')) {
    const [k, ...v] = part.trim().split('=');
    if (k === SESSION_COOKIE) return v.join('=') || null;
  }
  return null;
}

// ---------- admin SIWE (verifySiwe, EOAs in ADMIN_ADDRESSES only) ----------

const ALNUM = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
const nonceKey = (n: string) => `auth:siwe:${n}`;

export async function createSiweNonce(): Promise<string> {
  let out = '';
  while (out.length < 24)
    for (const b of randomBytes(48)) if (b < 248 && out.length < 24) out += ALNUM[b % 62];
  await getRedis().set(nonceKey(out), '1', 'EX', SIWE_NONCE_TTL_S);
  return out;
}

export const siweDeps = {
  now: () => new Date(),
  verify: (address: Address, message: string, signature: Hex) =>
    verifyMessage({ address, message, signature }),
};

function refuse(check: string): never {
  logger.warn({ check }, 'admin SIWE rejected');
  throw new AppError('UNAUTHENTICATED', 'We could not verify your wallet signature. Please try again.');
}

export async function verifyAdminSiwe(message: string, signature: Hex): Promise<Address> {
  let p: ReturnType<typeof parseSiweMessage>;
  try {
    p = parseSiweMessage(message);
  } catch {
    return refuse('parse');
  }
  if (!p.domain || !p.address || !p.uri || !p.nonce || !p.issuedAt || !p.chainId || !isAddress(p.address))
    refuse('fields');
  if (!settings.siweDomains.includes(p.domain)) refuse('domain');
  try {
    if (!settings.corsOrigins.includes(new URL(p.uri).origin)) refuse('uri');
  } catch {
    refuse('uri');
  }
  if (p.chainId !== settings.chainId) refuse('chain');
  if (p.version !== '1') refuse('version');
  if (p.statement !== SIWE_STATEMENT) refuse('statement');
  const now = siweDeps.now().getTime();
  const issued = p.issuedAt.getTime();
  if (issued > now + 60_000 || issued < now - 600_000) refuse('issued_at');
  if (p.expirationTime && p.expirationTime.getTime() <= now) refuse('expiration');
  if (!adminSet().has(p.address.toLowerCase())) refuse('not_admin');
  if (!/^[A-Za-z0-9]{16,}$/.test(p.nonce) || (await getRedis().del(nonceKey(p.nonce))) !== 1) refuse('nonce');
  let ok = false;
  try {
    ok = await siweDeps.verify(p.address, message, signature);
  } catch {
    ok = false;
  }
  if (!ok) refuse('signature');
  return getAddress(p.address);
}
