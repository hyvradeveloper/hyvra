import type { Context } from 'hono';
import { getConnInfo } from 'hono/bun';
import { config } from '../../config';
import { CLOUDFLARE_RANGES } from './cloudflare';

/** OFAC comprehensively sanctioned regions (todo 16 R7/R8). Regions inside Ukraine are not country codes: not covered. */
export const SANCTIONED_COUNTRIES = ['CU', 'IR', 'KP', 'SY'] as const;

export const geoSettings = {
  trustProxy: config.TRUST_PROXY,
  cardBlocked: new Set<string>(config.CARD_BLOCKED_COUNTRIES),
  stockClosed: new Set<string>([...config.STOCK_CLOSED_COUNTRIES, ...SANCTIONED_COUNTRIES]),
  stockRoute: config.STOCK_ROUTE as string,
};

// ---------- CIDR matching (IPv4 and IPv6, BigInt) ----------

type Net = { v6: boolean; base: bigint; bits: number };

function parseIp(ip: string): { v6: boolean; n: bigint } | null {
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(ip);
  const s = mapped ? (mapped[1] as string) : ip;
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(s)) {
    let n = 0n;
    for (const part of s.split('.')) {
      const o = Number(part);
      if (o > 255) return null;
      n = (n << 8n) | BigInt(o);
    }
    return { v6: false, n };
  }
  if (!/^[0-9a-fA-F:]+$/.test(s) || !s.includes(':')) return null;
  const halves = s.split('::');
  if (halves.length > 2) return null;
  const head = halves[0] ? (halves[0] as string).split(':') : [];
  const tail = halves.length === 2 && halves[1] ? (halves[1] as string).split(':') : [];
  const fill = halves.length === 2 ? 8 - head.length - tail.length : 0;
  if (fill < 0 || (halves.length === 1 && head.length !== 8)) return null;
  const groups = [...head, ...Array<string>(fill).fill('0'), ...tail];
  let n = 0n;
  for (const g of groups) {
    if (!/^[0-9a-fA-F]{1,4}$/.test(g)) return null;
    n = (n << 16n) | BigInt(`0x${g}`);
  }
  return { v6: true, n };
}

function parseNet(cidr: string): Net {
  const [ip, bits] = cidr.split('/') as [string, string];
  const p = parseIp(ip);
  if (!p) throw new Error(`bad CIDR ${cidr}`);
  return { v6: p.v6, base: p.n, bits: Number(bits) };
}

const NETS: Net[] = CLOUDFLARE_RANGES.map(parseNet);

export function isCloudflarePeer(ip: string | undefined | null): boolean {
  if (!ip) return false;
  const p = parseIp(ip);
  if (!p) return false;
  const width = p.v6 ? 128 : 32;
  return NETS.some((n) => {
    if (n.v6 !== p.v6) return false;
    const shift = BigInt(width - n.bits);
    return p.n >> shift === n.base >> shift;
  });
}

// ---------- country ----------

export function peerOf(c: Context): string | undefined {
  try {
    return getConnInfo(c).remote.address;
  } catch {
    return undefined;
  }
}

/** R9: `cf-ipcountry` only from a Cloudflare peer and with TRUST_PROXY; XX (unknown) and T1 (Tor) are unknown. */
export function countryOf(
  c: Pick<Context, 'req'>,
  peer: string | undefined = peerOf(c as Context),
): string | null {
  if (!geoSettings.trustProxy || !isCloudflarePeer(peer)) return null;
  const v = c.req.header('cf-ipcountry')?.trim().toUpperCase();
  if (!v || !/^[A-Z]{2}$/.test(v) || v === 'XX' || v === 'T1') return null;
  return v;
}

/** R7: unknown is allowed (the caller logs `geo_unknown`). */
export function cardCountryAllowed(country: string | null): boolean {
  return country === null || !geoSettings.cardBlocked.has(country);
}

/** R8: unknown is closed, and STOCK_ROUTE=off closes it for everyone. */
export function stockCountryOpen(country: string | null): boolean {
  if (geoSettings.stockRoute === 'off') return false;
  return country !== null && !geoSettings.stockClosed.has(country);
}

/** The country list check alone, ignoring the route switch (the menu can say "region" instead of "not offered"). */
export function stockRegionClosed(country: string | null): boolean {
  return country === null || geoSettings.stockClosed.has(country);
}
