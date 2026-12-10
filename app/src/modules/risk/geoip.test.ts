import { afterEach, expect, test } from 'bun:test';
import { config } from '../../config';
import { type CountryDb, geoipSettings, geoSettings, resetGeoip } from './geofence';
import { GEOIP_CHECK_EVERY_MS, geoipPass } from './jobs';

const DAY = 86_400_000;
const real = { ...geoipSettings };
const realFailClosed = geoSettings.cardFailClosed;
afterEach(() => {
  Object.assign(geoipSettings, real);
  geoSettings.cardFailClosed = realFailClosed;
  resetGeoip();
});

const builtDaysAgo = (days: number) => {
  const db: CountryDb = { get: () => null, metadata: { buildEpoch: new Date(Date.now() - days * DAY) } };
  geoipSettings.mtime = () => 1;
  geoipSettings.open = () => db;
  resetGeoip();
};
const collect = () => {
  const sent: { key: string; level: string; message: string }[] = [];
  return {
    sent,
    alert: async (key: string, level: string, message: string) => void sent.push({ key, level, message }),
  };
};

test('F12 follow-up: a fresh country database raises no alert', async () => {
  builtDaysAgo(5);
  const a = collect();
  expect(await geoipPass(a.alert)).toMatchObject({ on: true, daysLeft: geoipSettings.maxAgeDays - 5 });
  expect(a.sent).toEqual([]);
});

test('F12 follow-up: a database inside the warning window warns before card orders are refused', async () => {
  builtDaysAgo(geoipSettings.maxAgeDays - geoipSettings.warnDays + 1);
  const a = collect();
  await geoipPass(a.alert);
  expect(a.sent).toHaveLength(1);
  expect(a.sent[0]).toMatchObject({ key: 'risk:geoip-aging', level: 'warning' });
  expect(a.sent[0]?.message).toContain('provision.sh --geoip');
});

test('F12 follow-up: a stale or missing database is a critical alert (fail closed refuses every card order)', async () => {
  geoSettings.cardFailClosed = true;
  builtDaysAgo(geoipSettings.maxAgeDays + 1);
  const a = collect();
  expect(await geoipPass(a.alert)).toMatchObject({ on: false });
  expect(a.sent[0]).toMatchObject({ key: 'risk:geoip-off', level: 'critical' });
  expect(a.sent[0]?.message).toContain('every card order is refused');
  geoipSettings.mtime = () => {
    throw new Error('ENOENT');
  };
  resetGeoip();
  const b = collect();
  await geoipPass(b.alert);
  expect(b.sent[0]).toMatchObject({ key: 'risk:geoip-off', level: 'critical' });
});

test('F12 follow-up wiring: the warning window comes from config and the check runs at least daily', () => {
  expect(real.warnDays).toBe(config.GEOIP_WARN_DAYS);
  expect(GEOIP_CHECK_EVERY_MS).toBeLessThanOrEqual(DAY);
});
