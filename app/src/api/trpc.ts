import { initTRPC, TRPCError } from '@trpc/server';
import type { Address } from 'viem';
import { ZodError } from 'zod';
import { AppError, toHttp } from '../lib/errors';
import { logger } from '../lib/logger';
import { hashIp, hit } from '../lib/ratelimit';
import { adminSet } from '../modules/auth/constants';

export type Session = {
  accountId: string;
  address: Address;
  /** A passkey assertion in the last 5 minutes. */
  fresh: boolean;
  /** 'admin' sessions come from SIWE by an ADMIN_ADDRESSES EOA and carry no account. */
  kind: 'user' | 'admin';
  id: string;
};

export type Ctx = {
  ip: string;
  ipBucket: string;
  session: Session | null;
  requestId: string;
  /** Raw session token from the cookie (rotation and logout). */
  sessionToken: string | null;
  userAgent: string | null;
  /** Response headers (Set-Cookie). */
  resHeaders: Headers;
  /** Todo 16: Cloudflare's country for this request when the peer is a Cloudflare IP; null when unknown. */
  ipCountry?: string | null;
};

const TRPC_CODE: Record<number, TRPCError['code']> = {
  400: 'BAD_REQUEST',
  401: 'UNAUTHORIZED',
  402: 'PAYMENT_REQUIRED',
  403: 'FORBIDDEN',
  404: 'NOT_FOUND',
  409: 'CONFLICT',
  413: 'PAYLOAD_TOO_LARGE',
  429: 'TOO_MANY_REQUESTS',
  502: 'BAD_GATEWAY',
  503: 'SERVICE_UNAVAILABLE',
};

/** Public error body: the AppError code and its deliberate message; anything else is a generic 500. */
function publicError(err: unknown): { code: TRPCError['code']; message: string; appCode: string } {
  if (err instanceof TRPCError && !(err.cause instanceof AppError)) {
    if (err.cause instanceof ZodError || err.code === 'BAD_REQUEST')
      return { code: 'BAD_REQUEST', message: 'Invalid request.', appCode: 'VALIDATION' };
    if (err.code === 'INTERNAL_SERVER_ERROR')
      return { code: err.code, message: 'Internal server error', appCode: 'INTERNAL' };
    return { code: err.code, message: err.message, appCode: err.code };
  }
  const inner = err instanceof TRPCError ? err.cause : err;
  const h = toHttp(inner);
  return {
    code: TRPC_CODE[h.status] ?? 'INTERNAL_SERVER_ERROR',
    message: h.body.error.message,
    appCode: h.body.error.code,
  };
}

export const t = initTRPC.context<Ctx>().create({
  isDev: false,
  errorFormatter({ shape, error }) {
    const p = publicError(error);
    // never a stack, a path, SQL or an RPC URL
    return {
      code: shape.code,
      message: p.message,
      data: { code: p.appCode, httpStatus: shape.data.httpStatus },
    };
  },
});

/** Turns thrown AppErrors into TRPCErrors with the right HTTP status (the formatter keeps the message safe). */
const errors = t.middleware(async ({ next, ctx, path }) => {
  const res = await next();
  if (!res.ok) {
    const p = publicError(res.error);
    if (p.code === 'INTERNAL_SERVER_ERROR')
      logger.error({ err: res.error.cause ?? res.error, path, requestId: ctx.requestId }, 'procedure failed');
    if (res.error.cause instanceof AppError || res.error.code !== p.code)
      throw new TRPCError({ code: p.code, message: p.message, cause: res.error.cause ?? res.error });
  }
  return res;
});

/** A fixed-window limit as a procedure middleware. `key` returning '' skips it. */
export function limit(name: string, points: number, windowSec: number, key: (ctx: Ctx) => string) {
  return t.middleware(async ({ ctx, next }) => {
    const id = key(ctx);
    if (id) {
      const { count, retryAfter } = await hit(`${name}:${id}`, windowSec);
      if (count > points) {
        ctx.resHeaders.set('retry-after', String(retryAfter));
        throw new AppError('RATE_LIMITED', 'Too many requests. Please slow down.');
      }
    }
    return next();
  });
}

export const ipLimitKey = (ctx: Ctx) => hashIp(ctx.ipBucket);
export const accountLimitKey = (ctx: Ctx) => ctx.session?.accountId || ctx.session?.address || '';

/** R13: writes are 30/min per account. */
export const WRITE_LIMIT = { points: 30, windowSec: 60 } as const;
const writes = t.middleware(async ({ ctx, type, next }) => {
  if (type === 'mutation' && ctx.session) {
    const { count, retryAfter } = await hit(`writes:${accountLimitKey(ctx)}`, WRITE_LIMIT.windowSec);
    if (count > WRITE_LIMIT.points) {
      ctx.resHeaders.set('retry-after', String(retryAfter));
      throw new AppError('RATE_LIMITED', 'Too many requests. Please slow down.');
    }
  }
  return next();
});

const base = t.procedure.use(errors).use(writes);

export const publicProcedure = base;

export const authedProcedure = base.use(({ ctx, next }) => {
  if (ctx.session?.kind !== 'user') throw new AppError('UNAUTHENTICATED', 'Sign in first.');
  return next({ ctx: { ...ctx, session: ctx.session } });
});

export const freshProcedure = authedProcedure.use(({ ctx, next }) => {
  if (!ctx.session.fresh) throw new AppError('REAUTH_REQUIRED', 'Confirm with your passkey first.');
  return next();
});

export const adminProcedure = base.use(({ ctx, next }) => {
  if (!ctx.session) throw new AppError('UNAUTHENTICATED', 'Sign in first.');
  if (ctx.session.kind !== 'admin' || !adminSet().has(ctx.session.address.toLowerCase()))
    throw new AppError('FORBIDDEN', 'Admins only.');
  return next({ ctx: { ...ctx, session: ctx.session } });
});
