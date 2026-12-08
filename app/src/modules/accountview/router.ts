import { z } from 'zod';
import { accountLimitKey, authedProcedure, limit, t } from '../../api/trpc';
import { opToJson } from '../accounts/userop';
import { buildRefund, getAccountView } from './service';

export const accountGetLimit = limit('account.get', 60, 60, accountLimitKey);
export const refundLimit = limit('reload.refund', 20, 60, accountLimitKey);

/** Merged into account.* by the root router. */
export const accountViewRouter = t.router({
  get: authedProcedure.use(accountGetLimit).query(({ ctx }) => getAccountView(ctx.session.accountId)),
});

/** Merged into reload.* by the root router. Signed and sent with account.submit({ id: prepId, assertion }). */
export const reloadRefundRouter = t.router({
  refund: authedProcedure
    .use(refundLimit)
    .input(
      z.object({
        orderId: z.string().regex(/^\d{1,30}$/),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      const r = await buildRefund(ctx.session.accountId, BigInt(input.orderId));
      return {
        prepId: r.prepId,
        id: r.prepId,
        userOp: opToJson(r.userOp),
        hash: r.hash,
        challenge: r.challenge,
        sponsored: r.sponsored,
        notice: null,
      };
    }),
});
