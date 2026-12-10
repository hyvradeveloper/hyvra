import { z } from 'zod';
import { accountLimitKey, authedProcedure, ipLimitKey, limit, publicProcedure, t } from '../../api/trpc';
import { config } from '../../config';
import { ensureAccountRow } from '../auth/service';
import {
  getAccount,
  opStatus,
  prepareUserOp,
  registerAccount,
  SPONSOR_PURPOSES,
  type SponsorPurpose,
  submitUserOp,
} from './service';
import type { AuthenticationResponseJSON, RegistrationResponseJSON } from './webauthn';
import { registrationOptions } from './webauthn';

/** Purposes a client may name; card_pay is server only. */
type ClientPurpose = Exclude<SponsorPurpose, 'card_pay'>;

// tRPC procedures account.* (todo 10's root router mounts them at /trpc). prepare/submit/opStatus need a session.

const hex = z.string().regex(/^0x[0-9a-fA-F]*$/);
const address = z.string().regex(/^0x[0-9a-fA-F]{40}$/);
const b64u = z
  .string()
  .regex(/^[A-Za-z0-9_-]*={0,2}$/)
  .max(16_384);

const registrationSchema = z
  .object({
    id: b64u,
    rawId: b64u,
    type: z.literal('public-key'),
    response: z.object({ clientDataJSON: b64u, attestationObject: b64u }).passthrough(),
    clientExtensionResults: z.record(z.string(), z.unknown()).default({}),
  })
  .passthrough();
const assertionSchema = z
  .object({
    id: b64u,
    rawId: b64u,
    type: z.literal('public-key'),
    response: z.object({ clientDataJSON: b64u, authenticatorData: b64u, signature: b64u }).passthrough(),
    clientExtensionResults: z.record(z.string(), z.unknown()).default({}),
  })
  .passthrough();
const prepareSchema = z.object({
  calls: z
    .array(
      z.object({
        to: address,
        value: z
          .string()
          .regex(/^\d{1,78}$/)
          .default('0'),
        data: hex.default('0x'),
      }),
    )
    .min(1)
    .max(16),
  purpose: z.enum(SPONSOR_PURPOSES as [ClientPurpose, ...ClientPurpose[]]),
});
const submitSchema = z.object({ id: z.string().uuid(), assertion: assertionSchema });
const statusSchema = z.object({ userOpHash: z.string().regex(/^0x[0-9a-fA-F]{64}$/) });

export const registerLimit = limit('account.register', 10, 60, ipLimitKey);
export const prepareIpLimit = limit('account.prepare.ip', 60, 60, ipLimitKey);
export const prepareAccountLimit = limit('account.prepare.acct', 30, 60, accountLimitKey);

export const accountRouter = t.router({
  registerOptions: publicProcedure
    .use(registerLimit)
    .mutation(() =>
      registrationOptions({ userHandle: crypto.randomUUID(), rpId: config.WEBAUTHN_RP_ID, rpName: 'Hyvra' }),
    ),
  register: publicProcedure
    .use(registerLimit)
    .input(registrationSchema)
    .mutation(async ({ input }) => {
      const r = await registerAccount(input as unknown as RegistrationResponseJSON);
      await ensureAccountRow(await getAccount(r.accountId));
      return r;
    }),
  prepare: authedProcedure
    .use(prepareIpLimit)
    .use(prepareAccountLimit)
    .input(prepareSchema)
    .mutation(async ({ ctx, input }) => {
      const calls = input.calls.map((x) => ({
        to: x.to as `0x${string}`,
        value: BigInt(x.value),
        data: x.data as `0x${string}`,
      }));
      const r = await prepareUserOp(ctx.session.accountId, calls, { purpose: input.purpose });
      const userOp = Object.fromEntries(
        Object.entries(r.userOp).map(([k, v]) => [k, typeof v === 'bigint' ? v.toString() : v]),
      );
      return {
        id: r.id,
        userOp,
        hash: r.hash,
        challenge: r.challenge,
        sponsored: r.sponsored,
        notice: r.notice ?? null,
      };
    }),
  submit: authedProcedure
    .use(prepareIpLimit)
    .input(submitSchema)
    .mutation(({ ctx, input }) =>
      submitUserOp(ctx.session.accountId, input.id, input.assertion as unknown as AuthenticationResponseJSON),
    ),
  opStatus: authedProcedure
    .use(prepareIpLimit)
    .input(statusSchema)
    .query(({ input }) => opStatus(input.userOpHash as `0x${string}`)),
});
