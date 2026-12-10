import { Hono } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { cors } from 'hono/cors';
import { config } from './config';
import { type Env, jsonError, notFound, requestId } from './lib/http';
import { MAX_BODY_BYTES, MAX_REQUEST_BODY_BYTES, MAX_WS_PAYLOAD_BYTES } from './lib/limits';
import { ipKey, rateLimit } from './lib/ratelimit';
import { websocket } from './lib/ws';

export const GLOBAL_LIMIT = { points: 300, windowSec: 60 } as const;
const HEALTH_PATHS = new Set(['/health', '/v1/health']);

/** The app with its middleware. Modules are passed in because importing them has side effects (payment providers). */
export function buildApp(mounts: readonly ((app: Hono<Env>) => void)[]): Hono<Env> {
  const app = new Hono<Env>();
  app.use('*', requestId);
  app.use(
    '*',
    cors({
      origin: (origin) => (config.CORS_ORIGINS.includes(origin) ? origin : null),
      credentials: true,
      // BACKLOG 71.1: idempotency-key is allowed so a cached older site bundle (it sent the header on every mutation)
      // still passes a cross-origin preflight. The server does not read it; the site no longer sends it.
      allowHeaders: ['content-type', 'authorization', 'x-hyvra-session', 'idempotency-key'],
      allowMethods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
      exposeHeaders: ['x-request-id'],
    }),
  );
  app.use(
    '*',
    bodyLimit({
      maxSize: MAX_BODY_BYTES,
      onError: (c) =>
        c.json(
          { error: { code: 'PAYLOAD_TOO_LARGE', message: 'Request body is too large (1 MiB limit).' } },
          413,
        ),
    }),
  );
  // R13: 300 requests a minute per IP /64 across the whole API (procedures add stricter limits). /health is not
  // counted (BACKLOG 89): it must answer, and name the part, when the limiter's Redis is the part that is down; its
  // result is cached (healthSettings.cacheMs), so requests share one check.
  const globalLimit = rateLimit({
    name: 'global',
    key: ipKey,
    points: GLOBAL_LIMIT.points,
    windowSec: GLOBAL_LIMIT.windowSec,
  });
  app.use('*', (c, next) => (HEALTH_PATHS.has(c.req.path) ? next() : globalLimit(c, next)));
  app.onError(jsonError);
  app.notFound(notFound);
  for (const mount of mounts) mount(app);
  return app;
}

/** Everything `Bun.serve` needs to run the app, limits included. */
export function serveOptions(app: Hono<Env>, port: number) {
  return {
    port,
    fetch: app.fetch,
    maxRequestBodySize: MAX_REQUEST_BODY_BYTES,
    websocket: { ...websocket, maxPayloadLength: MAX_WS_PAYLOAD_BYTES },
  };
}
