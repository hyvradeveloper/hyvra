/**
 * Validated environment variables.
 *
 * `publicEnv` holds `NEXT_PUBLIC_*` values — inlined into the client bundle,
 * safe in the browser. `getServerEnv()` holds server-only values (secrets) —
 * never read it from client code; on the client those values are `undefined`.
 *
 * A missing/invalid variable fails fast with a clear zod error rather than
 * surfacing as a confusing runtime bug later.
 */

import { z } from "zod";

/**
 * Treat an empty env var as unset.
 *
 * `cp .env.example .env` leaves declared-but-blank keys (`CONTACT_ENDPOINT=`),
 * which reach us as `""` — and `""` is not `undefined`, so an `.optional()`
 * schema would reject it as "Invalid URL". Without this, the documented setup
 * flow would break every optional variable the moment someone copied the
 * example file.
 */
const optionalUrl = () =>
  z.preprocess((v) => (v === "" ? undefined : v), z.url().optional());

const publicSchema = z.object({
  NEXT_PUBLIC_SITE_URL: optionalUrl(),
  /**
   * The API origin (production: https://api.get-hyvra.com). Empty means same origin, for local dev only: vercel.json
   * has no /api rewrite (F25), so a Vercel production build refuses an empty value (`assertApiOrigin`).
   */
  NEXT_PUBLIC_API_ORIGIN: optionalUrl(),
  /** 99901 prod, 99801 testnet, 31337 fork. */
  NEXT_PUBLIC_CHAIN_ID: z.preprocess((v) => (v === "" || v === undefined ? 99901 : Number(v)), z.number().int().positive()),
  /** "1" keeps every page out of search (pre-launch); unset it at launch. */
  NEXT_PUBLIC_NOINDEX: z.preprocess((v) => v === "1" || v === "true", z.boolean()),
});

/** An optional string, empty treated as unset (same reason as `optionalUrl`). */
const optionalString = () =>
  z.preprocess((v) => (v === "" ? undefined : v), z.string().optional());

const serverSchema = z.object({
  /** Optional upstream the contact endpoint forwards leads to (CRM / webhook). */
  CONTACT_ENDPOINT: optionalUrl(),
  /**
   * Vercel's production domain (a system variable, set at build time, no
   * scheme). The site's origin falls back to it when `NEXT_PUBLIC_SITE_URL` is
   * unset — see `src/lib/site.ts`.
   */
  VERCEL_PROJECT_PRODUCTION_URL: optionalString(),
  /** `production` | `preview` | `development` on Vercel builds (system variable). */
  VERCEL_ENV: optionalString(),
  /**
   * Search Console's HTML-tag verification code (the `content` value only).
   * Renders `<meta name="google-site-verification">` — see `src/lib/site.ts`.
   */
  GOOGLE_SITE_VERIFICATION: optionalString(),
  /** Bing Webmaster Tools' code — renders `<meta name="msvalidate.01">`. */
  BING_SITE_VERIFICATION: optionalString(),
});

/**
 * F25 follow-up: with no /api rewrite, a production site without NEXT_PUBLIC_API_ORIGIN would call /api/trpc and get
 * 404 on every request. A Vercel production build (VERCEL_ENV=production) fails instead. In the browser VERCEL_ENV
 * is not inlined, so this only ever throws at build time.
 */
export function assertApiOrigin(origin: string | undefined, vercelEnv: string | undefined): void {
  if (vercelEnv === "production" && !origin)
    throw new Error(
      "NEXT_PUBLIC_API_ORIGIN must be set for a Vercel production build (https://api.get-hyvra.com): the site has no /api rewrite.",
    );
}

/** Public env — safe to read anywhere (server or client). */
export const publicEnv = publicSchema.parse({
  NEXT_PUBLIC_SITE_URL: process.env.NEXT_PUBLIC_SITE_URL,
  NEXT_PUBLIC_API_ORIGIN: process.env.NEXT_PUBLIC_API_ORIGIN,
  NEXT_PUBLIC_CHAIN_ID: process.env.NEXT_PUBLIC_CHAIN_ID,
  NEXT_PUBLIC_NOINDEX: process.env.NEXT_PUBLIC_NOINDEX,
});
assertApiOrigin(publicEnv.NEXT_PUBLIC_API_ORIGIN, process.env.VERCEL_ENV);

let cachedServerEnv: z.infer<typeof serverSchema> | undefined;

/**
 * Server-only env. Call from route handlers / server code only — parsed
 * lazily so the client bundle never evaluates it.
 */
export function getServerEnv() {
  cachedServerEnv ??= serverSchema.parse({
    CONTACT_ENDPOINT: process.env.CONTACT_ENDPOINT,
    VERCEL_PROJECT_PRODUCTION_URL: process.env.VERCEL_PROJECT_PRODUCTION_URL,
    VERCEL_ENV: process.env.VERCEL_ENV,
    GOOGLE_SITE_VERIFICATION: process.env.GOOGLE_SITE_VERIFICATION,
    BING_SITE_VERIFICATION: process.env.BING_SITE_VERIFICATION,
  });
  return cachedServerEnv;
}
