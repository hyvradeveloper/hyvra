import { z } from 'zod';
import { accountLimitKey, authedProcedure, freshProcedure, limit, t } from '../../api/trpc';
import {
  cardCodes,
  cardDetails,
  cardTypeOptions,
  createCard,
  freezeCard,
  getCard,
  unfreezeCard,
} from './service';

export const cardCreateLimit = limit('card.create', 5, 60, accountLimitKey);
export const cardSecretsLimit = limit('card.secrets', 10, 60, accountLimitKey);
/** BACKLOG 108: card codes are polled on demand from a panel; each call is one izipay request (30/min account budget). */
export const cardCodesLimit = limit('card.codes', 12, 60, accountLimitKey);

const cardType = z.string().regex(/^[a-z0-9_]{1,32}$/);

export const cardRouter = t.router({
  create: authedProcedure
    .use(cardCreateLimit)
    .input(z.object({ cardType: cardType.optional() }).optional())
    .mutation(({ ctx, input }) =>
      createCard(ctx.session.accountId, { ipCountry: ctx.ipCountry ?? null }, input?.cardType),
    ),
  get: authedProcedure.query(({ ctx }) => getCard(ctx.session.accountId)),
  /** Card types offered at issue (IZIPAY_CARD_TYPES) and the default. */
  types: authedProcedure.query(() => cardTypeOptions()),
  /**
   * R14 + BACKLOG 108: card number, expiry and CVV of the caller's own card. Fresh passkey assertion; the answer is
   * never cached, stored or logged.
   */
  secrets: freshProcedure.use(cardSecretsLimit).mutation(async ({ ctx }) => {
    ctx.resHeaders.set('cache-control', 'no-store');
    return cardDetails(ctx.session.accountId);
  }),
  /** BACKLOG 108: the card's recent email OTP codes (shared cardholder inbox, so shown here). Own card only. */
  otp: authedProcedure.use(cardCodesLimit).mutation(async ({ ctx }) => {
    ctx.resHeaders.set('cache-control', 'no-store');
    return cardCodes(ctx.session.accountId, 'otp');
  }),
  /** BACKLOG 108: Apple Pay code (mastercard_applepay cards only). Own card only. */
  applePayCode: authedProcedure.use(cardCodesLimit).mutation(async ({ ctx }) => {
    ctx.resHeaders.set('cache-control', 'no-store');
    return cardCodes(ctx.session.accountId, 'applePay');
  }),
  freeze: authedProcedure.mutation(({ ctx }) => freezeCard(ctx.session.accountId)),
  unfreeze: freshProcedure.mutation(({ ctx }) => unfreezeCard(ctx.session.accountId)),
});
