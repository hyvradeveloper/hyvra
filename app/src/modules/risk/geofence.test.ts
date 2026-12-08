import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { setupTestDb, type TestDb } from '../../../test/db-setup';
import { eligibility, riskEvents } from '../../db/schema';
import { closeRedis } from '../../lib/redis';
import { countryOf, geoSettings, isCloudflarePeer, stockCountryOpen } from './geofence';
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
});
