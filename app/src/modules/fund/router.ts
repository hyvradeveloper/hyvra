import { eq } from 'drizzle-orm';
import { z } from 'zod';
import { accountLimitKey, authedProcedure, limit, t } from '../../api/trpc';
import { db } from '../../db/client';
import { accounts } from '../../db/schema';
import { AppError } from '../../lib/errors';
import { opToJson } from '../accounts/userop';
import { relayInQuote } from './relayIn';
import { fundRoutes } from './routes';
import { buildSwapIn } from './swapIn';

// fund.* (todo 17). swapBuild ops are signed and sent with account.submit({ id: prepId, assertion }).

export const fundLimit = limit('fund', 30, 60, accountLimitKey);
const micros = z.string().regex(/^\d{1,15}$/);

export const fundRouter = t.router({
  routes: authedProcedure.use(fundLimit).query(({ ctx }) => fundRoutes(ctx.session.accountId)),
  relayQuote: authedProcedure
    .use(fundLimit)
    .input(z.object({ amount: micros }))
    .query(async ({ ctx, input }) => {
      const [a] = await db
        .select({ address: accounts.address })
        .from(accounts)
        .where(eq(accounts.id, ctx.session.accountId));
      if (!a) throw new AppError('NOT_FOUND', 'Account not found.');
      return relayInQuote(a.address, BigInt(input.amount));
    }),
  swapBuild: authedProcedure
    .use(fundLimit)
    .input(z.object({ asset: z.enum(['HYPE', 'kHYPE']), amountIn: z.string().regex(/^\d{1,30}$/) }))
    .mutation(async ({ ctx, input }) => {
      const r = await buildSwapIn(ctx.session.accountId, input.asset, BigInt(input.amountIn));
      return {
        prepId: r.prepId,
        id: r.prepId,
        userOp: opToJson(r.userOp),
        hash: r.hash,
        challenge: r.challenge,
        sponsored: r.sponsored,
        notice: r.notice?.message ?? null,
        minOut: r.minOut,
        quoteOut: r.quoteOut,
      };
    }),
});
