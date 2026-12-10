import { fetchRequestHandler } from '@trpc/server/adapters/fetch';
import type { Hono } from 'hono';
import { db } from '../db/client';
import type { Env } from '../lib/http';
import { logger } from '../lib/logger';
import { clientIp, ipBucket } from '../lib/ratelimit';
import { accountRouter } from '../modules/accounts/router';
// BACKLOG 38
import { accountViewRouter, reloadRefundRouter } from '../modules/accountview/router';
import { settings } from '../modules/auth/constants';
import { authRouter } from '../modules/auth/router';
import { loadSession, tokenFromCookie } from '../modules/auth/service';
// Todo 12: auto-reload.
import { autoreloadRouter } from '../modules/autoreload/router';
import { cardRouter } from '../modules/cards/router';
// todo 17
import { fundRouter } from '../modules/fund/router';
// todo 15
import { hyperRouter } from '../modules/hyper/router';
import { readStatus } from '../modules/indexer/cursor';
// todo 16
import { notificationsRouter } from '../modules/notifier/router';
// todo 17
import { payAccountRouter, payRouter } from '../modules/pay/router';
import { reloadRouter } from '../modules/reload/router';
// todo 13
import { rewardsRouter } from '../modules/rewards/router';
import { countryOf } from '../modules/risk/geofence';
import { riskAdminRouter } from '../modules/risk/router';
// todo 14
import { epochsRouter, runnerAdminRouter, runnerRewardsRouter } from '../modules/runner/router';
// todo 17
import { statementsRouter } from '../modules/statements/router';
import { statusRouter } from '../modules/status/router';
import { adminProcedure, type Ctx, t } from './trpc';

// reload.* lives in modules/reload/router.ts (todo 11); re-exported for the root tests.
export { type ChainOrder, reloadDeps } from '../modules/reload/router';

// ---------- admin ----------

const adminRouter = t.router({
  /** Indexer head, last applied block and staleness (the safety table's lag and stall inputs). */
  indexerStatus: adminProcedure.query(() => readStatus(db)),
  // todo 16
  risk: riskAdminRouter,
});

// ---------- the app router ----------

export const appRouter = t.router({
  auth: authRouter,
  // todo 17: account.claimNumber
  account: t.mergeRouters(accountRouter, payAccountRouter, accountViewRouter),
  card: cardRouter,
  // BACKLOG 38: reload.refund
  reload: t.mergeRouters(reloadRouter, reloadRefundRouter),
  // Todo 12
  autoreload: autoreloadRouter,
  rewards: t.mergeRouters(rewardsRouter, runnerRewardsRouter),
  // todo 14
  epochs: epochsRouter,
  runner: runnerAdminRouter,
  // todo 15
  hyper: hyperRouter,
  // todo 16
  status: statusRouter,
  notifications: notificationsRouter,
  admin: adminRouter,
  // todo 17
  pay: payRouter,
  statements: statementsRouter,
  fund: fundRouter,
});
export type AppRouter = typeof appRouter;

/** R12: one row per procedure path. Default deny: a procedure missing here fails the route-auth test. */
export const ROUTE_AUTH: Record<string, 'public' | 'authed' | 'fresh' | 'admin'> = {
  'auth.loginOptions': 'public',
  'auth.login': 'public',
  'auth.logout': 'public',
  'auth.me': 'authed',
  'auth.session': 'public',
  'auth.siweNonce': 'public',
  'auth.adminSiwe': 'public',
  'account.registerOptions': 'public',
  'account.register': 'public',
  'account.prepare': 'authed',
  'account.submit': 'authed',
  'account.opStatus': 'authed',
  // BACKLOG 38
  'account.get': 'authed',
  'reload.refund': 'authed',
  'card.create': 'authed',
  'card.get': 'authed',
  'card.issueQuote': 'authed',
  'card.payBuild': 'authed',
  'card.topupQuote': 'authed',
  'card.topup': 'authed',
  'card.payment': 'authed',
  'card.secrets': 'fresh',
  // BACKLOG 108
  'card.types': 'authed',
  'card.otp': 'authed',
  'card.applePayCode': 'authed',
  'card.freeze': 'authed',
  'card.unfreeze': 'fresh',
  'reload.quote': 'authed',
  'reload.build': 'authed',
  'reload.status': 'authed',
  // todo 13
  'rewards.menu': 'authed',
  'rewards.getMix': 'authed',
  'rewards.setMix': 'authed',
  'rewards.history': 'authed',
  'rewards.preview': 'authed',
  // todo 14
  'rewards.claimBuild': 'authed',
  'epochs.leaves': 'public',
  'runner.finalRun': 'admin',
  'runner.status': 'admin',
  'admin.indexerStatus': 'admin',
  // todo 15
  'hyper.linkChallenge': 'authed',
  'hyper.link': 'fresh',
  'hyper.unlink': 'fresh',
  'hyper.state': 'authed',
  'hyper.get': 'authed',
  // todo 16
  'status.public': 'public',
  'notifications.list': 'authed',
  'notifications.read': 'authed',
  'admin.risk.state': 'admin',
  'admin.risk.pauseCardOrders': 'admin',
  'admin.risk.resumeCardOrders': 'admin',
  'admin.risk.switchProgram': 'admin',
  'admin.risk.freezeAccount': 'admin',
  'admin.risk.unfreezeAccount': 'admin',
  // Todo 12
  'autoreload.set': 'fresh',
  'autoreload.clear': 'fresh',
  'autoreload.get': 'authed',
  // todo 17
  'account.claimNumber': 'authed',
  'pay.lookup': 'authed',
  'pay.build': 'authed',
  'statements.range': 'authed',
  'statements.month': 'authed',
  'statements.csv': 'authed',
  'statements.list': 'authed',
  'fund.routes': 'authed',
  'fund.relayQuote': 'authed',
  'fund.swapBuild': 'authed',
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
          ipCountry: countryOf(c),
        };
      },
      onError({ error, path }) {
        if (error.code === 'INTERNAL_SERVER_ERROR')
          logger.error({ err: error.cause ?? error, path, requestId: c.get('requestId') }, 'trpc error');
      },
    });
  });
}
