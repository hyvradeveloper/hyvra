import type { Context, Hono } from 'hono';
import { config } from '../../config';
import { sql } from '../../db/client';
import type { Env } from '../../lib/http';
import { getRedis } from '../../lib/redis';
import { geofenceState } from '../risk/geofence';

type Check = 'ok' | 'down';

async function withTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error('timeout')), ms);
  });
  try {
    return await Promise.race([p, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

const check = (fn: () => Promise<unknown>): Promise<Check> =>
  withTimeout(Promise.resolve().then(fn), healthSettings.timeoutMs).then(
    () => 'ok' as const,
    () => 'down' as const,
  );

async function rpcChainId(url: string, ms: number): Promise<string> {
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'eth_chainId', params: [] }),
    signal: AbortSignal.timeout(ms),
  });
  const json = (await res.json()) as { result?: string };
  if (!json.result) throw new Error('no result');
  return json.result;
}

/** F13: every RPC URL at once; the chain is down only when none answers (the app itself falls back the same way). */
export async function chainProbeOf(urls: readonly string[], ms = 2000): Promise<string> {
  if (urls.length === 0) throw new Error('no RPC url');
  return Promise.any(urls.map((u) => rpcChainId(u, ms)));
}

const chainProbe = (): Promise<string> =>
  chainProbeOf(config.RPC_URLS.length > 0 ? config.RPC_URLS : [config.PUBLIC_RPC_URL].filter(Boolean));

type Health = {
  ok: boolean;
  version: string;
  chainId: number;
  db: Check;
  redis: Check;
  chain: Check;
  /** F12: 'off' when the local country database is missing, unreadable or stale (informational: ok ignores it). */
  geofence: 'on' | 'off';
  geofenceReason?: string;
};

export const healthSettings = { cacheMs: 5_000, timeoutMs: 2_000 };
/** What each part's check runs (tests swap them to take a part down). Each is bounded by healthSettings.timeoutMs. */
export const healthProbes: Record<'db' | 'redis' | 'chain', () => Promise<unknown>> = {
  db: () => sql`select 1`,
  redis: () => getRedis().ping(),
  chain: chainProbe,
};
let cached: { at: number; result: Promise<Health> } | null = null;
export const resetHealthCache = (): void => {
  cached = null;
};

async function readHealth(): Promise<Health> {
  const [db, redis, chain] = await Promise.all([
    check(healthProbes.db),
    check(healthProbes.redis),
    check(healthProbes.chain),
  ]);
  return {
    ok: db === 'ok' && redis === 'ok' && chain === 'ok',
    version: config.APP_VERSION,
    chainId: config.CHAIN_ID,
    db,
    redis,
    chain,
    ...geofenceField(),
  };
}

function geofenceField(): Pick<Health, 'geofence' | 'geofenceReason'> {
  const g = geofenceState();
  return g.on ? { geofence: 'on' } : { geofence: 'off', geofenceReason: g.reason };
}

export default (app: Hono<Env>) => {
  // unauthenticated, so requests share one check: each would otherwise spend RPC quota and database time
  const handler = async (c: Context<Env>) => {
    if (!cached || Date.now() - cached.at >= healthSettings.cacheMs) {
      cached = { at: Date.now(), result: readHealth() };
    }
    const h = await cached.result;
    // BACKLOG 89: 503 when any part is down; the body names it (db, redis or chain: "down")
    return c.json(h, h.ok ? 200 : 503);
  };
  app.get('/health', handler);
  app.get('/v1/health', handler);
};
