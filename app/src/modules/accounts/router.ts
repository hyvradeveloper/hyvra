import type { Context, Hono } from 'hono';
import { z } from 'zod';
import { config } from '../../config';
import { AppError } from '../../lib/errors';
import type { Env } from '../../lib/http';
import { ipKey, rateLimit } from '../../lib/ratelimit';
import {
  accountByAddress,
  opStatus,
  prepareUserOp,
  registerAccount,
  SPONSOR_PURPOSES,
  type SponsorPurpose,
  submitUserOp,
} from './service';
import type { AuthenticationResponseJSON, RegistrationResponseJSON } from './webauthn';
import { registrationOptions } from './webauthn';

// Procedures under /trpc/account.* (POST, JSON body, JSON result). Todo 10's root router takes these over; until then
// this module mounts them itself. prepare/submit need the signed-in user that todo 10's session middleware sets.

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
  purpose: z.enum(SPONSOR_PURPOSES as [SponsorPurpose, ...SponsorPurpose[]]),
});
const submitSchema = z.object({ id: z.string().uuid(), assertion: assertionSchema });
const statusSchema = z.object({ userOpHash: z.string().regex(/^0x[0-9a-fA-F]{64}$/) });

async function body<T>(c: Context<Env>, schema: z.ZodType<T>): Promise<T> {
  let raw: unknown = {};
  try {
    const text = await c.req.text();
    raw = text ? JSON.parse(text) : {};
  } catch {
    throw new AppError('VALIDATION', 'Invalid JSON.');
  }
  const parsed = schema.safeParse(raw);
  if (!parsed.success)
    throw new AppError('VALIDATION', 'Invalid request.', 400, { issues: parsed.error.issues.length });
  return parsed.data;
}

/** The signed-in account (todo 10's session sets c.var.user). */
async function accountId(c: Context<Env>): Promise<string> {
  const user = c.get('user');
  if (!user) throw new AppError('UNAUTHENTICATED', 'Sign in first.');
  const row = await accountByAddress(user.address);
  if (!row) throw new AppError('UNAUTHENTICATED', 'Sign in first.');
  return row.id;
}

const accountKey = (c: Context<Env>) => {
  const user = c.get('user');
  return user ? user.address.toLowerCase() : '';
};

export const registerLimit = rateLimit({ name: 'account.register', key: ipKey, points: 10, windowSec: 60 });
export const prepareIpLimit = rateLimit({
  name: 'account.prepare.ip',
  key: ipKey,
  points: 60,
  windowSec: 60,
});
export const prepareAccountLimit = rateLimit({
  name: 'account.prepare.acct',
  key: accountKey,
  points: 30,
  windowSec: 60,
});

export function mountAccountRoutes(app: Hono<Env>): void {
  app.post('/trpc/account.registerOptions', registerLimit, async (c) => {
    const options = await registrationOptions({
      userHandle: crypto.randomUUID(),
      rpId: config.WEBAUTHN_RP_ID,
      rpName: 'Hyvra',
    });
    return c.json(options);
  });
  app.post('/trpc/account.register', registerLimit, async (c) => {
    const resp = (await body(c, registrationSchema)) as unknown as RegistrationResponseJSON;
    return c.json(await registerAccount(resp));
  });
  app.post('/trpc/account.prepare', prepareIpLimit, prepareAccountLimit, async (c) => {
    const input = await body(c, prepareSchema);
    const id = await accountId(c);
    const calls = input.calls.map((x) => ({
      to: x.to as `0x${string}`,
      value: BigInt(x.value),
      data: x.data as `0x${string}`,
    }));
    const r = await prepareUserOp(id, calls, { purpose: input.purpose });
    const userOp = Object.fromEntries(
      Object.entries(r.userOp).map(([k, v]) => [k, typeof v === 'bigint' ? v.toString() : v]),
    );
    return c.json({
      id: r.id,
      userOp,
      hash: r.hash,
      challenge: r.challenge,
      sponsored: r.sponsored,
      notice: r.notice ?? null,
    });
  });
  app.post('/trpc/account.submit', prepareIpLimit, async (c) => {
    const input = await body(c, submitSchema);
    const id = await accountId(c);
    return c.json(await submitUserOp(id, input.id, input.assertion as unknown as AuthenticationResponseJSON));
  });
  app.post('/trpc/account.opStatus', prepareIpLimit, async (c) => {
    const input = await body(c, statusSchema);
    return c.json(await opStatus(input.userOpHash as `0x${string}`));
  });
}

export default mountAccountRoutes;
