import { eq } from 'drizzle-orm';
import { z } from 'zod';
import { authedProcedure, ipLimitKey, limit, publicProcedure, t } from '../../api/trpc';
import { accounts } from '../../db/schema';
import { AppError } from '../../lib/errors';
import { hashIp } from '../../lib/ratelimit';
import type { AuthenticationResponseJSON } from '../accounts/webauthn';
import { AUTH_LIMIT } from './constants';
import {
  authDb,
  clearedCookie,
  createSession,
  createSiweNonce,
  loginOptions,
  loginWithPasskey,
  revokeSession,
  sessionCookie,
  verifyAdminSiwe,
} from './service';

const b64u = z
  .string()
  .regex(/^[A-Za-z0-9_-]*={0,2}$/)
  .max(16_384);
export const assertionSchema = z
  .object({
    id: b64u,
    rawId: b64u,
    type: z.literal('public-key'),
    response: z.object({ clientDataJSON: b64u, authenticatorData: b64u, signature: b64u }).passthrough(),
    clientExtensionResults: z.record(z.string(), z.unknown()).default({}),
  })
  .passthrough();

const authLimited = publicProcedure.use(limit('auth', AUTH_LIMIT.points, AUTH_LIMIT.windowSec, ipLimitKey));

async function meOf(accountId: string, address: string) {
  const [row] = await authDb.db.select().from(accounts).where(eq(accounts.id, accountId));
  if (!row) return null;
  return { accountId: row.id, address, number: row.number, tier: row.tier, frozen: row.frozen };
}

export const authRouter = t.router({
  /** Mutation: stores a single-use challenge (300 s). */
  loginOptions: authLimited
    .input(
      z
        .object({
          address: z
            .string()
            .regex(/^0x[0-9a-fA-F]{40}$/)
            .optional(),
        })
        .default({}),
    )
    .mutation(({ input }) => loginOptions(input.address)),

  login: authLimited.input(z.object({ assertion: assertionSchema })).mutation(async ({ ctx, input }) => {
    const r = await loginWithPasskey(input.assertion as unknown as AuthenticationResponseJSON);
    const { token } = await createSession(
      { kind: 'user', accountId: r.accountId, address: r.address, fresh: true },
      { userAgent: ctx.userAgent, ipHash: hashIp(ctx.ipBucket), replaces: ctx.sessionToken },
    );
    ctx.resHeaders.append('set-cookie', sessionCookie(token));
    return r;
  }),

  logout: publicProcedure.mutation(async ({ ctx }) => {
    await revokeSession(ctx.sessionToken);
    ctx.resHeaders.append('set-cookie', clearedCookie());
    return { ok: true as const };
  }),

  me: authedProcedure.query(async ({ ctx }) => {
    const me = await meOf(ctx.session.accountId, ctx.session.address);
    if (!me) throw new AppError('UNAUTHENTICATED', 'Sign in first.');
    return me;
  }),

  /**
   * BACKLOG 71.9: the site's first read. A signed-out visitor gets 200 `{ signedIn: false }` instead of auth.me's 401,
   * which Chromium logs as a console error on every gate view. auth.me keeps its 401 for every other caller.
   */
  session: publicProcedure.query(async ({ ctx }) => {
    const s = ctx.session;
    const me = s?.kind === 'user' && s.accountId ? await meOf(s.accountId, s.address) : null;
    return me ? { signedIn: true as const, me } : { signedIn: false as const, me: null };
  }),

  /** Admin SIWE step 1: a single-use nonce (300 s). */
  siweNonce: authLimited.mutation(async () => ({ nonce: await createSiweNonce() })),

  adminSiwe: authLimited
    .input(z.object({ message: z.string().max(4096), signature: z.string().regex(/^0x[0-9a-fA-F]{130}$/) }))
    .mutation(async ({ ctx, input }) => {
      const address = await verifyAdminSiwe(input.message, input.signature as `0x${string}`);
      const { token } = await createSession(
        { kind: 'admin', accountId: null, address, fresh: false },
        { userAgent: ctx.userAgent, ipHash: hashIp(ctx.ipBucket), replaces: ctx.sessionToken },
      );
      ctx.resHeaders.append('set-cookie', sessionCookie(token));
      return { ok: true as const };
    }),
});
