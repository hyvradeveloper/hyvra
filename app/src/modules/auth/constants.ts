import { config } from '../../config';

export const SESSION_COOKIE = 'hyvra_session';
/** R11: 12 h sessions. */
export const SESSION_SECONDS = 12 * 60 * 60;
/** freshProcedure: a passkey assertion within the last 5 min. */
export const FRESH_MS = 5 * 60 * 1000;
/** Login challenge life, single use. */
export const LOGIN_CHALLENGE_TTL_S = 300;
export const SIWE_NONCE_TTL_S = 300;
export const SIWE_STATEMENT = 'Sign in to the Hyvra admin.';
/** R13: auth procedures 10/min per IP /64. */
export const AUTH_LIMIT = { points: 10, windowSec: 60 } as const;

/** Runtime settings, read through this object so tests can override them (config is frozen). */
export const settings = {
  corsOrigins: [...config.CORS_ORIGINS] as string[],
  adminAddresses: [...config.ADMIN_ADDRESSES] as string[],
  siweDomains: [...config.SIWE_ALLOWED_DOMAINS] as string[],
  chainId: config.CHAIN_ID,
  cookieSecure: config.COOKIE_SECURE,
};

export const adminSet = (): Set<string> => new Set(settings.adminAddresses.map((a) => a.toLowerCase()));
