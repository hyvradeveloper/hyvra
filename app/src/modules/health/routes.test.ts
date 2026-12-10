import { afterAll, afterEach, expect, spyOn, test } from 'bun:test';
import { Hono } from 'hono';
import { buildApp } from '../../app';
import type { Env } from '../../lib/http';
import { closeRedis, getRedis } from '../../lib/redis';
import { geoipSettings, resetGeoip } from '../risk/geofence';
import health, { chainProbeOf, healthProbes, healthSettings, resetHealthCache } from './routes';

const realProbes = { ...healthProbes };
const realTimeout = healthSettings.timeoutMs;
afterEach(() => {
  Object.assign(healthProbes, realProbes);
  healthSettings.timeoutMs = realTimeout;
  resetHealthCache();
});
afterAll(closeRedis);

test('health reports chain 99901', async () => {
  const app = new Hono<Env>();
  health(app);
  resetHealthCache();
  for (const path of ['/health', '/v1/health']) {
    const res = await app.request(path);
    const body = (await res.json()) as Record<string, unknown>;
    expect(res.status).toBe(body.ok === true ? 200 : 503);
    expect(
      Object.keys(body)
        .filter((k) => k !== 'geofenceReason')
        .sort(),
    ).toEqual(['chain', 'chainId', 'db', 'geofence', 'ok', 'redis', 'version']);
    expect(body.chainId).toBe(99901);
    expect(['ok', 'down']).toContain(body.db as string);
    expect(['ok', 'down']).toContain(body.redis as string);
  }
});

test('L-4: requests inside the cache window share one check', async () => {
  const realFetch = globalThis.fetch;
  let rpcCalls = 0;
  globalThis.fetch = (async () => {
    rpcCalls++;
    return new Response(JSON.stringify({ result: '0x1' }));
  }) as unknown as typeof fetch;
  const app = new Hono<Env>();
  health(app);
  resetHealthCache();
  try {
    await Promise.all([app.request('/health'), app.request('/health')]);
    await app.request('/health');
    expect(rpcCalls).toBe(1);
    resetHealthCache();
    await app.request('/health');
    expect(rpcCalls).toBe(2);
  } finally {
    globalThis.fetch = realFetch;
  }
});

const never = () => new Promise<never>(() => {});
/** A reply within `ms`, or the string 'no reply' (the BACKLOG 89 symptom: the request hung). */
const within = (p: Promise<Response> | Response, ms: number) =>
  Promise.race([p, new Promise<'no reply'>((r) => setTimeout(() => r('no reply'), ms))]);

test('BACKLOG 89: with Redis unreachable, /health answers 503 naming redis through the whole middleware stack', async () => {
  // an unreachable Redis queues every command forever (maxRetriesPerRequest: null): ping and the global limiter hang
  const r = getRedis();
  const multi = spyOn(r, 'multi').mockImplementation((() => {
    const m = { incr: () => m, expire: () => m, ttl: () => m, exec: never };
    return m;
  }) as unknown as typeof r.multi);
  try {
    healthSettings.timeoutMs = 100;
    healthProbes.db = async () => 1;
    healthProbes.redis = never;
    healthProbes.chain = async () => 'ok';
    const app = buildApp([health]);
    for (const path of ['/health', '/v1/health']) {
      const res = await within(app.request(path), 3000);
      expect(res).not.toBe('no reply');
      if (res === 'no reply') return;
      expect(res.status).toBe(503);
      const body = (await res.json()) as Record<string, unknown>;
      expect(body).toMatchObject({ ok: false, db: 'ok', redis: 'down', chain: 'ok', chainId: 99901 });
    }
  } finally {
    multi.mockRestore();
  }
});

test('BACKLOG 89: with the database down, /health answers 503 naming db; all parts up is 200', async () => {
  healthSettings.timeoutMs = 100;
  healthProbes.db = never;
  healthProbes.redis = async () => 'PONG';
  healthProbes.chain = async () => 'ok';
  const app = new Hono<Env>();
  health(app);
  const res = await within(app.request('/health'), 3000);
  expect(res).not.toBe('no reply');
  if (res === 'no reply') return;
  expect(res.status).toBe(503);
  expect(await res.json()).toMatchObject({ ok: false, db: 'down', redis: 'ok', chain: 'ok' });
  healthProbes.db = () => Promise.reject(new Error('connection refused'));
  resetHealthCache();
  expect(await (await app.request('/health')).json()).toMatchObject({ ok: false, db: 'down' });
  healthProbes.db = async () => 1;
  resetHealthCache();
  const up = await app.request('/health');
  expect(up.status).toBe(200);
  expect(await up.json()).toMatchObject({ ok: true, db: 'ok', redis: 'ok', chain: 'ok' });
});

test('F13: chain is down only when no RPC URL answers; a stalled first URL with a working fallback is ok', async () => {
  const good = Bun.serve({
    port: 0,
    hostname: '127.0.0.1',
    fetch: () => Response.json({ jsonrpc: '2.0', id: 1, result: '0x1863d' }),
  });
  const stall = Bun.serve({
    port: 0,
    hostname: '127.0.0.1',
    fetch: () => new Promise<Response>(() => {}),
  });
  try {
    const s = `http://127.0.0.1:${stall.port}`;
    const g = `http://127.0.0.1:${good.port}`;
    expect(await chainProbeOf([s, g], 500)).toBe('0x1863d');
    expect(await chainProbeOf(['http://127.0.0.1:1', g], 500)).toBe('0x1863d');
    await expect(chainProbeOf([s], 200)).rejects.toThrow();
    await expect(chainProbeOf([], 200)).rejects.toThrow();
  } finally {
    good.stop(true);
    stall.stop(true);
  }
});

test('F12: /health says whether the card geofence can see countries; off does not fail the health check', async () => {
  healthProbes.db = async () => 1;
  healthProbes.redis = async () => 'PONG';
  healthProbes.chain = async () => 'ok';
  const real = { ...geoipSettings };
  try {
    geoipSettings.mtime = () => {
      throw new Error('ENOENT');
    };
    resetGeoip();
    const app = new Hono<Env>();
    health(app);
    const off = await app.request('/health');
    expect(off.status).toBe(200);
    expect(await off.json()).toMatchObject({ ok: true, geofence: 'off', geofenceReason: 'missing' });
    geoipSettings.mtime = () => 1;
    geoipSettings.open = () => ({ get: () => null, metadata: { buildEpoch: new Date() } });
    resetGeoip();
    resetHealthCache();
    expect(await (await app.request('/health')).json()).toMatchObject({ ok: true, geofence: 'on' });
  } finally {
    Object.assign(geoipSettings, real);
    resetGeoip();
  }
});
