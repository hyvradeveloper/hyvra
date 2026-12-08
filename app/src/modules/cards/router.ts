import { accountLimitKey, authedProcedure, freshProcedure, limit, t } from '../../api/trpc';
import { cardSecrets, createCard, freezeCard, getCard, unfreezeCard } from './service';

export const cardCreateLimit = limit('card.create', 5, 60, accountLimitKey);
export const cardSecretsLimit = limit('card.secrets', 10, 60, accountLimitKey);

export const cardRouter = t.router({
  create: authedProcedure
    .use(cardCreateLimit)
    .mutation(({ ctx }) => createCard(ctx.session.accountId, { ipCountry: ctx.ipCountry ?? null })),
  get: authedProcedure.query(({ ctx }) => getCard(ctx.session.accountId)),
  /** R14: fresh passkey assertion; the answer is never cached, stored or logged. */
  secrets: freshProcedure.use(cardSecretsLimit).mutation(async ({ ctx }) => {
    ctx.resHeaders.set('cache-control', 'no-store');
    return cardSecrets(ctx.session.accountId);
  }),
  freeze: authedProcedure.mutation(({ ctx }) => freezeCard(ctx.session.accountId)),
  unfreeze: freshProcedure.mutation(({ ctx }) => unfreezeCard(ctx.session.accountId)),
});
