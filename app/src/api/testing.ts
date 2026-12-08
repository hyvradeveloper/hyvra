import { buildApp } from '../app';
import { accounts } from '../db/schema';
import type { Db } from '../db/types';
import { routeModules } from '../lib/modules';
import { createSession, sessionCookie } from '../modules/auth/service';

/** Test helpers for the tRPC API (not imported by app code). */
export const ORIGIN = 'http://localhost:7000';
export const testApp = () => buildApp(routeModules);

const r16 = () => Math.floor(Math.random() * 0xffff).toString(16);
/** A fresh IPv6 /64 so tests never share a rate-limit bucket. */
export const freshIp = () => `2001:db8:${r16()}:${r16()}::1`;

export type Call = { status: number; body: unknown; headers: Headers };

/** Calls a procedure the way the web client does: queries GET ?input=, mutations POST JSON with an Origin. */
export async function call(
  app: ReturnType<typeof testApp>,
  path: string,
  input: unknown,
  opts: { type?: 'query' | 'mutation'; cookie?: string; ip?: string; origin?: string | null } = {},
): Promise<Call> {
  const headers: Record<string, string> = { 'x-forwarded-for': opts.ip ?? freshIp() };
  if (opts.cookie) headers.cookie = opts.cookie;
  let res: Response;
  if ((opts.type ?? 'mutation') === 'query') {
    const q = input === undefined ? '' : `?input=${encodeURIComponent(JSON.stringify(input))}`;
    res = await app.request(`/trpc/${path}${q}`, { headers });
  } else {
    if (opts.origin !== null) headers.origin = opts.origin ?? ORIGIN;
    res = await app.request(`/trpc/${path}`, {
      method: 'POST',
      headers: { ...headers, 'content-type': 'application/json' },
      body: input === undefined ? undefined : JSON.stringify(input),
    });
  }
  let body: unknown = null;
  try {
    body = await res.json();
  } catch {
    body = null;
  }
  return { status: res.status, body, headers: res.headers };
}

/** The `result.data` of a tRPC success body. */
export const data = <T>(c: Call): T => (c.body as { result: { data: T } }).result.data;

/** A signed-in user (accounts row + session) without a passkey ceremony. Returns the Cookie header value. */
export async function signIn(
  db: Db,
  opts: { address?: string; kind?: 'user' | 'admin'; fresh?: boolean; accountId?: string } = {},
): Promise<{ cookie: string; accountId: string | null; address: string }> {
  const address = (
    opts.address ?? `0x${crypto.randomUUID().replaceAll('-', '').padEnd(40, '0')}`
  ).toLowerCase();
  let accountId: string | null = null;
  if ((opts.kind ?? 'user') === 'user') {
    const [row] = await db
      .insert(accounts)
      .values({ ...(opts.accountId ? { id: opts.accountId } : {}), address: address as `0x${string}` })
      .onConflictDoUpdate({ target: accounts.address, set: { frozen: false } })
      .returning({ id: accounts.id });
    accountId = row?.id ?? null;
  }
  const { token } = await createSession({
    kind: opts.kind ?? 'user',
    accountId,
    address,
    fresh: opts.fresh ?? false,
  });
  return { cookie: sessionCookie(token).split(';')[0] as string, accountId, address };
}
