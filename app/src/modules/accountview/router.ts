import { accountLimitKey, authedProcedure, limit, t } from '../../api/trpc';
import { AppError } from '../../lib/errors';
import { opToJson } from '../accounts/userop';
import { orderIdForRef, orderKeyInput, orderKeyOf } from '../reload/router';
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
    // BACKLOG 71.2: the site's orderRef, or the escrow's decimal id
    .input(orderKeyInput)
    .mutation(async ({ ctx, input }) => {
      const key = orderKeyOf(input);
      const id = 'id' in key ? key.id : await orderIdForRef(ctx.session.accountId, key.ref);
      if (id === null) throw new AppError('NOT_FOUND', 'Reload not found.');
      const r = await buildRefund(ctx.session.accountId, id);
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
