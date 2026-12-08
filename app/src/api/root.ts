import { fetchRequestHandler } from '@trpc/server/adapters/fetch';
import { eq } from 'drizzle-orm';
import type { Hono } from 'hono';
import type { Address } from 'viem';
import { z } from 'zod';
import { db } from '../db/client';
import { reloadOrders } from '../db/schema';
import { contractAddresses } from '../lib/contracts';
import { AppError } from '../lib/errors';
import type { Env } from '../lib/http';
import { logger } from '../lib/logger';
import { clientIp, ipBucket } from '../lib/ratelimit';
import { publicClient } from '../lib/viem';
import { accountRouter } from '../modules/accounts/router';
import { settings } from '../modules/auth/constants';
import { authRouter } from '../modules/auth/router';
import { loadSession, tokenFromCookie } from '../modules/auth/service';
import { readStatus } from '../modules/indexer/cursor';
import { reloadEscrowAbi } from '../shared/abi';
import { adminProcedure, authedProcedure, type Ctx, t } from './trpc';

// ---------- reload.status stub (todo 11 replaces it; R9 / KEEP-6: a dead indexer never hides an order's state) ----------

const ESCROW_STATUS = ['none', 'open', 'filled', 'refunded'] as const;
export type ChainOrder = { account: Address; status: number; amount: bigint; fee: bigint; deadline: bigint };
export const reloadDeps = {
  async readOrder(id: bigint): Promise<ChainOrder | null> {
    const escrow = contractAddresses().escrow;
    if (!escrow) return null;
    const o = await publicClient.readContract({
      address: escrow,
      abi: reloadEscrowAbi,
      functionName: 'orders',
      args: [id],
    });
    return o as ChainOrder;
  },
};

const reloadRouter = t.router({
  status: authedProcedure
    .input(z.object({ id: z.string().regex(/^\d{1,30}$/) }))
    .query(async ({ ctx, input }) => {
      const id = BigInt(input.id);
      const [row] = await db.select().from(reloadOrders).where(eq(reloadOrders.id, id));
      // a settled order in the index is final for this account
      if (row && row.accountId === ctx.session.accountId && row.status !== 'open')
        return { id: input.id, status: row.status, source: 'index' as const };
      // missing, still open, or the index lags: the escrow's own state answers
      let o: ChainOrder | null;
      try {
        o = await reloadDeps.readOrder(id);
      } catch {
        throw new AppError(
          'UPSTREAM_UNAVAILABLE',
          'The network is not responding. Please try again shortly.',
        );
      }
      if (!o || o.status === 0 || o.account.toLowerCase() !== ctx.session.address.toLowerCase())
        throw new AppError('NOT_FOUND', 'Reload not found.');
      return { id: input.id, status: ESCROW_STATUS[o.status] ?? 'none', source: 'chain' as const };
    }),
});

// ---------- admin ----------

const adminRouter = t.router({
  /** Indexer head, last applied block and staleness (the safety table's lag and stall inputs). */
  indexerStatus: adminProcedure.query(() => readStatus(db)),
});

// ---------- the app router ----------

export const appRouter = t.router({
  auth: authRouter,
  account: accountRouter,
  reload: reloadRouter,
  admin: adminRouter,
});
export type AppRouter = typeof appRouter;

/** R12: one row per procedure path. Default deny: a procedure missing here fails the route-auth test. */
export const ROUTE_AUTH: Record<string, 'public' | 'authed' | 'fresh' | 'admin'> = {
  'auth.loginOptions': 'public',
  'auth.login': 'public',
  'auth.logout': 'public',
  'auth.me': 'authed',
  'auth.siweNonce': 'public',
  'auth.adminSiwe': 'public',
  'account.registerOptions': 'public',
  'account.register': 'public',
  'account.prepare': 'authed',
  'account.submit': 'authed',
  'account.opStatus': 'authed',
  'reload.status': 'authed',
  'admin.indexerStatus': 'admin',
};

/** R14: a mutation must come from a listed Origin (CSRF); reads may come from anywhere CORS allows. */
export function originAllowed(method: string, origin: string | undefined): boolean {
  if (method === 'GET' || method === 'HEAD' || method === 'OPTIONS') return true;
  return !!origin && settings.corsOrigins.includes(origin);
}

export function mountTrpc(app: Hono<Env>): void {
  app.all('/trpc/*', async (c) => {
    if (!originAllowed(c.req.method, c.req.header('origin')))
      return c.json({ error: { code: 'FORBIDDEN', message: 'Origin not allowed.' } }, 403);
    const ip = clientIp(c);
    return fetchRequestHandler({
      endpoint: '/trpc',
      req: c.req.raw,
      router: appRouter,
      allowBatching: false,
      async createContext({ resHeaders }): Promise<Ctx> {
        const sessionToken = tokenFromCookie(c.req.header('cookie'));
        return {
          ip,
          ipBucket: ipBucket(ip),
          session: await loadSession(sessionToken),
          sessionToken,
          requestId: c.get('requestId'),
          userAgent: c.req.header('user-agent') ?? null,
          resHeaders,
        };
      },
      onError({ error, path }) {
        if (error.code === 'INTERNAL_SERVER_ERROR')
          logger.error({ err: error.cause ?? error, path, requestId: c.get('requestId') }, 'trpc error');
      },
    });
  });
}
