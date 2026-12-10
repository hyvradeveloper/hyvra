import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { setupTestDb, type TestDb } from '../../../test/db-setup';
import { config } from '../../config';
import { eligibility, riskEvents } from '../../db/schema';
import { closeRedis } from '../../lib/redis';
import {
  type CountryDb,
  cardCountryAllowed,
  countryOf,
  geofenceState,
  geoipSettings,
  geoSettings,
  isCloudflarePeer,
  resetGeoip,
  stockCountryOpen,
} from './geofence';
import { allowCardOrder, stockEligible } from './index';
import { pauseCardOrders } from './state';
import { makeAccount } from './testkit';

let t: TestDb;
beforeAll(async () => {
  t = await setupTestDb();
});
beforeEach(async () => {
  await t.reset();
  geoSettings.trustProxy = true;
  geoSettings.stockRoute = 'off';
});
const realGeoip = { ...geoipSettings };
const realFailClosed = geoSettings.cardFailClosed;
afterEach(() => {
  Object.assign(geoipSettings, realGeoip);
  geoSettings.cardFailClosed = realFailClosed;
  resetGeoip();
});
afterAll(async () => {
  geoSettings.stockRoute = 'off';
  await t.close();
  await closeRedis();
});

const req = (country?: string) =>
  ({ req: { header: (n: string) => (n === 'cf-ipcountry' ? country : undefined) } }) as never;
const CF4 = '173.245.48.9';
const CF6 = '2606:4700::6810:1';

describe('geofence', () => {
  test('blocked country refused, unknown allowed and logged', async () => {
    const a = await makeAccount(t.db, 1);
    for (const c of ['CU', 'IR', 'KP', 'SY', 'RU', 'BY'])
      expect(await allowCardOrder({ ipCountry: c, accountId: a.id })).toEqual({
        ok: false,
        reason: 'country',
      });
    expect(await allowCardOrder({ ipCountry: 'FR' })).toEqual({ ok: true });
    expect(await allowCardOrder({ ipCountry: null, accountId: a.id })).toEqual({ ok: true });
    const events = await t.db.select().from(riskEvents);
    expect(events.filter((e) => e.kind === 'geo_unknown')).toHaveLength(1);
    expect(events.filter((e) => e.kind === 'geo_blocked')).toHaveLength(6);
    // a paused program refuses whatever the country
    await pauseCardOrders('0xadmin', 'BIN problem');
    expect(await allowCardOrder({ ipCountry: 'FR' })).toEqual({ ok: false, reason: 'program_paused' });
  });

  test('stock closed by default and for listed countries', async () => {
    const a = await makeAccount(t.db, 2);
    await t.db
      .insert(eligibility)
      .values({ accountId: a.id, residenceSig: `0x${'11'.repeat(65)}` as `0x${string}` });
    // STOCK_ROUTE=off: closed for everyone, even a clean country with a signed statement
    expect(await stockEligible(a.id, { ipCountry: 'FR' })).toBe(false);
    expect(stockCountryOpen('FR')).toBe(false);
    geoSettings.stockRoute = 'on';
    expect(await stockEligible(a.id, { ipCountry: 'FR' })).toBe(true);
    for (const c of ['US', 'GB', 'CH', 'SG', 'CU', 'IR', 'KP', 'SY'])
      expect([c, await stockEligible(a.id, { ipCountry: c })]).toEqual([c, false]);
    expect(await stockEligible(a.id, { ipCountry: null })).toBe(false); // unknown = closed
    const b = await makeAccount(t.db, 3);
    expect(await stockEligible(b.id, { ipCountry: 'FR' })).toBe(false); // no signed residence statement
  });

  test('spoofed header ignored', () => {
    expect(isCloudflarePeer(CF4)).toBe(true);
    expect(isCloudflarePeer(CF6)).toBe(true);
    expect(isCloudflarePeer('8.8.8.8')).toBe(false);
    expect(isCloudflarePeer('2001:db8::1')).toBe(false);
    expect(isCloudflarePeer('not an ip')).toBe(false);
    expect(countryOf(req('DE'), CF4)).toBe('DE');
    expect(countryOf(req('de'), CF6)).toBe('DE');
    // the same header from any other peer, or with no peer, is ignored
    expect(countryOf(req('DE'), '8.8.8.8')).toBeNull();
    expect(countryOf(req('DE'), '127.0.0.1')).toBeNull();
    expect(countryOf(req('DE'), undefined)).toBeNull();
    // unknown markers and junk
    expect(countryOf(req('XX'), CF4)).toBeNull();
    expect(countryOf(req('T1'), CF4)).toBeNull();
    expect(countryOf(req('Germany'), CF4)).toBeNull();
    expect(countryOf(req(undefined), CF4)).toBeNull();
    // TRUST_PROXY off: never trusted
    geoSettings.trustProxy = false;
    expect(countryOf(req('DE'), CF4)).toBeNull();
  });

  // ---------- F12: the country from the real client address, on the box with no Cloudflare ----------
  const DAY = 86_400_000;
  const fakeDb = (table: Record<string, string>, builtDaysAgo = 5) => {
    let opened = 0;
    let gets = 0;
    const db: CountryDb = {
      get: (ip) => {
        gets++;
        return table[ip] ? { country: { iso_code: table[ip] } } : null;
      },
      metadata: { buildEpoch: new Date(Date.now() - builtDaysAgo * DAY) },
    };
    geoipSettings.mtime = () => 1;
    geoipSettings.open = () => {
      opened++;
      return db;
    };
    return { opened: () => opened, gets: () => gets };
  };
  const behindCaddy = (headers: Record<string, string>) =>
    ({ req: { header: (n: string) => headers[n] } }) as never;

  test('F12: behind Caddy (loopback peer, DNS only) a sanctioned client is resolved locally and refused', async () => {
    fakeDb({ '5.160.0.1': 'IR', '2a01:4f8::1': 'DE' });
    expect(geofenceState()).toMatchObject({ on: true });
    expect(countryOf(behindCaddy({ 'x-forwarded-for': '5.160.0.1' }), '127.0.0.1')).toBe('IR');
    expect(countryOf(behindCaddy({ 'x-forwarded-for': '2a01:4f8::1' }), '::1')).toBe('DE');
    const a = await makeAccount(t.db, 4);
    const ipCountry = countryOf(behindCaddy({ 'x-forwarded-for': '5.160.0.1' }), '127.0.0.1');
    expect(await allowCardOrder({ ipCountry, accountId: a.id })).toEqual({ ok: false, reason: 'country' });
  });

  test('F12: a client-set country or address header from the loopback peer changes nothing', () => {
    fakeDb({ '5.160.0.1': 'IR', '8.8.8.8': 'US' });
    const spoofed = behindCaddy({
      'x-forwarded-for': '5.160.0.1',
      'cf-ipcountry': 'FR',
      'cf-connecting-ip': '8.8.8.8',
      'true-client-ip': '8.8.8.8',
    });
    expect(countryOf(spoofed, '127.0.0.1')).toBe('IR');
    // a direct (non-proxy) peer: its own address, never a header
    expect(countryOf(behindCaddy({ 'x-forwarded-for': '5.160.0.1', 'cf-ipcountry': 'FR' }), '8.8.8.8')).toBe(
      'US',
    );
  });

  test('F12: a missing, unreadable or stale database turns the geofence off; fail closed refuses unknown', async () => {
    geoipSettings.mtime = () => {
      throw new Error('ENOENT');
    };
    expect(geofenceState()).toEqual({ on: false, reason: 'missing' });
    expect(countryOf(behindCaddy({ 'x-forwarded-for': '5.160.0.1' }), '127.0.0.1')).toBeNull();
    resetGeoip();
    geoipSettings.mtime = () => 1;
    geoipSettings.open = () => {
      throw new Error('bad file');
    };
    expect(geofenceState()).toEqual({ on: false, reason: 'unreadable' });
    resetGeoip();
    fakeDb({ '5.160.0.1': 'IR' }, geoipSettings.maxAgeDays + 1);
    expect(geofenceState()).toMatchObject({ on: false, reason: 'stale' });
    expect(countryOf(behindCaddy({ 'x-forwarded-for': '5.160.0.1' }), '127.0.0.1')).toBeNull();

    const a = await makeAccount(t.db, 5);
    geoSettings.cardFailClosed = true;
    expect(cardCountryAllowed(null)).toBe(false);
    expect(await allowCardOrder({ ipCountry: null, accountId: a.id })).toEqual({
      ok: false,
      reason: 'country_unknown',
    });
    expect(await allowCardOrder({ ipCountry: 'FR', accountId: a.id })).toEqual({ ok: true });
    geoSettings.cardFailClosed = false;
    expect(cardCountryAllowed(null)).toBe(true);
  });

  test('F12: the database is read once and lookups are cached', () => {
    const f = fakeDb({ '5.160.0.1': 'IR' });
    for (let i = 0; i < 5; i++) countryOf(behindCaddy({ 'x-forwarded-for': '5.160.0.1' }), '127.0.0.1');
    expect(f.opened()).toBe(1);
    expect(f.gets()).toBe(1);
  });
});

test('F12 wiring: the geofence reads its database settings from config', () => {
  expect(geoipSettings.path).toBe(config.GEOIP_DB_PATH);
  expect(geoipSettings.maxAgeDays).toBe(config.GEOIP_MAX_AGE_DAYS);
  expect(realFailClosed).toBe(config.CARD_GEO_FAIL_CLOSED ?? config.NODE_ENV === 'production');
});
