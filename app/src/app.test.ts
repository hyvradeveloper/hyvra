import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import type { Hono } from 'hono';
import { buildApp, serveOptions } from './app';
import { config } from './config';
import type { Env } from './lib/http';
import { MAX_WS_PAYLOAD_BYTES } from './lib/limits';

// A throwaway route to post to: the app has no body-reading route yet.
const echo = (app: Hono<Env>) => {
  app.post('/v1/echo', async (c) => c.json({ bytes: (await c.req.text()).length }));
};
const mounts = [echo];
let server: ReturnType<typeof Bun.serve>;
let base: string;

beforeAll(() => {
  server = Bun.serve(serveOptions(buildApp(mounts), 0) as never);
  base = `127.0.0.1:${server.port}`;
});
afterAll(() => {
  server.stop(true);
});

const post = (size: number, headers: Record<string, string> = {}) =>
  fetch(`http://${base}/v1/echo`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: 'a'.repeat(size),
  });

describe('request bodies (L-1)', () => {
  test('a 2 MB POST gets 413 as JSON', async () => {
    const r = await post(2 * 1000 * 1000);
    expect(r.status).toBe(413);
    expect(((await r.json()) as { error: { code: string } }).error.code).toBe('PAYLOAD_TOO_LARGE');
  });
  test('a body over the limit is refused without a content-length as well', async () => {
    const chunk = new Uint8Array(256 * 1024);
    let n = 0;
    const body = new ReadableStream<Uint8Array>({
      pull(c) {
        if (n++ < 8) c.enqueue(chunk);
        else c.close();
      },
    });
    const r = await fetch(`http://${base}/v1/echo`, { method: 'POST', body, duplex: 'half' } as never);
    expect(r.status).toBe(413);
  });
  test('a body under the limit reaches the route', async () => {
    const r = await post(1000);
    expect(r.status).toBe(200);
  });
  test('Bun itself is configured to stop oversized requests', () => {
    expect(serveOptions(buildApp(mounts), 0).maxRequestBodySize).toBeGreaterThan(0);
    expect(serveOptions(buildApp(mounts), 0).websocket.maxPayloadLength).toBe(MAX_WS_PAYLOAD_BYTES);
  });
});

describe('CORS (BACKLOG 71.1)', () => {
  test('a preflight carrying idempotency-key from an allowed origin passes', async () => {
    const origin = config.CORS_ORIGINS[0] ?? 'http://localhost:7000';
    const res = await fetch(`http://${base}/v1/echo`, {
      method: 'OPTIONS',
      headers: {
        origin,
        'access-control-request-method': 'POST',
        'access-control-request-headers': 'content-type,idempotency-key',
      },
    });
    expect(res.status).toBeLessThan(300);
    expect(res.headers.get('access-control-allow-origin')).toBe(origin);
    const allowed = (res.headers.get('access-control-allow-headers') ?? '').toLowerCase().split(',');
    expect(allowed.map((h) => h.trim())).toContain('idempotency-key');
  });
});
