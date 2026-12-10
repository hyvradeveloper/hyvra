import { z } from 'zod';
import { accountLimitKey, authedProcedure, freshProcedure, limit, t } from '../../api/trpc';
import { issuePlan } from '../reload/plan';
import { accountAddress } from '../reload/quote';
import { buildCardPay } from './pay';
import {
  cardCodes,
  cardDetails,
  cardTypeOptions,
  freezeCard,
  getCard,
  requestCard,
  unfreezeCard,
} from './service';
import { paymentStatus, quoteTopup, requestTopup } from './topup';

export const cardCreateLimit = limit('card.create', 5, 60, accountLimitKey);
/** Issue fee design 3 step 5: each build asks Relay for a quote and prepares a user operation. */
export const cardPayBuildLimit = limit('card.payBuild', 6, 60, accountLimitKey);
/** Issue fee design 4: each top-up quote asks Relay for a live quote; each top-up opens an izipay invoice. */
export const cardTopupQuoteLimit = limit('card.topupQuote', 20, 60, accountLimitKey);
export const cardTopupLimit = limit('card.topup', 5, 60, accountLimitKey);
export const cardSecretsLimit = limit('card.secrets', 10, 60, accountLimitKey);
/** BACKLOG 108: card codes are polled on demand from a panel; each call is one izipay request (30/min account budget). */
export const cardCodesLimit = limit('card.codes', 12, 60, accountLimitKey);

const cardType = z.string().regex(/^[a-z0-9_]{1,32}$/);
/** USD / USDC micros as a decimal string. */
const micros = z.string().regex(/^\d{1,15}$/);

export const cardRouter = t.router({
  create: authedProcedure
    .use(cardCreateLimit)
    .input(z.object({ cardType: cardType.optional() }).optional())
    .mutation(({ ctx, input }) =>
      requestCard(ctx.session.accountId, { ipCountry: ctx.ipCountry ?? null }, input?.cardType),
    ),
  /** The one user operation that pays the account's own card invoice through Relay (signed on the site). */
  payBuild: authedProcedure
    .use(cardPayBuildLimit)
    .input(z.object({ paymentId: z.string().uuid() }))
    .mutation(({ ctx, input }) => buildCardPay(ctx.session.accountId, input.paymentId)),
  /** Design 4 step 1: the lines of a direct top-up of `amount` (what izipay charges, USD micros). */
  topupQuote: authedProcedure
    .use(cardTopupQuoteLimit)
    .input(z.object({ amount: micros }))
    .query(({ ctx, input }) => quoteTopup(ctx.session.accountId, BigInt(input.amount))),
  /** Design 4 step 2: opens the izipay top-up invoice the account pays itself (then card.payBuild). */
  topup: authedProcedure
    .use(cardTopupLimit)
    .input(z.object({ amount: micros, maxTotal: micros }))
    .mutation(({ ctx, input }) =>
      requestTopup(ctx.session.accountId, BigInt(input.amount), BigInt(input.maxTotal), {
        ipCountry: ctx.ipCountry ?? null,
      }),
    ),
  /** The state of one of the account's own card payments (status polling). */
  payment: authedProcedure
    .input(z.object({ paymentId: z.string().uuid() }))
    .query(({ ctx, input }) => paymentStatus(ctx.session.accountId, input.paymentId)),
  get: authedProcedure.query(({ ctx }) => getCard(ctx.session.accountId)),
  /** Card types offered at issue (IZIPAY_CARD_TYPES) and the default. */
  types: authedProcedure.query(() => cardTypeOptions()),
  /** BACKLOG 111 rule 3: card issue price = izipay issue fee + the live Relay fee that pays its invoice (USD micros). */
  issueQuote: authedProcedure.query(async ({ ctx }) => {
    // design 4: quoted with the paying account as Relay's user
    const q = await issuePlan(await accountAddress(ctx.session.accountId));
    return {
      issueFee: q.issueFeeMicros.toString(),
      relayFee: q.relayFeeMicros.toString(),
      total: q.totalMicros.toString(),
    };
  }),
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
