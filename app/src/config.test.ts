import { expect, test } from 'bun:test';
import { ConfigError, loadConfig } from './config';
import { JOB_NAMES, selectJobs } from './lib/modules';

test('defaults load', () => {
  const { config } = loadConfig({});
  expect(config.PORT).toBe(8080);
  expect(config.CHAIN_ID).toBe(99901);
  expect(config.HYPEREVM_CHAIN_ID).toBe(999);
  expect(config.ROLE).toBe('api');
  expect('KEEPER_PRIVATE_KEY' in config).toBe(false);
});

test('refuses unknown chain id', () => {
  for (const bad of [`${46}${63}`, '1', '999', '0']) {
    expect(() => loadConfig({ CHAIN_ID: bad })).toThrow(ConfigError);
  }
  for (const good of ['99901', '99801', '31337']) {
    expect(loadConfig({ CHAIN_ID: good }).config.CHAIN_ID).toBe(Number(good));
  }
  expect(() => loadConfig({ HYPEREVM_CHAIN_ID: '99901' })).toThrow(ConfigError);
  expect(loadConfig({ HYPEREVM_CHAIN_ID: '998' }).config.HYPEREVM_CHAIN_ID).toBe(998);
});

test('invalid values report names only', () => {
  const bad = 'SUPERSECRETVALUE';
  try {
    loadConfig({ PORT: bad, CHAIN_ID: '0xABC', ROLE: 'x' });
    throw new Error('should fail');
  } catch (e) {
    expect(e).toBeInstanceOf(ConfigError);
    const msg = (e as Error).message;
    expect(msg).toContain('PORT');
    expect(msg).toContain('CHAIN_ID');
    expect(msg).toContain('ROLE');
    expect(msg).not.toContain(bad);
    expect(msg).not.toContain('0xABC');
  }
});

test('csv and booleans', () => {
  const { config } = loadConfig({ CORS_ORIGINS: 'a, b,,c', TRUST_PROXY: 'false' });
  expect(config.CORS_ORIGINS).toEqual(['a', 'b', 'c']);
  expect(config.TRUST_PROXY).toBe(false);
});

test('production refuses alto and empty validator', () => {
  const base = {
    NODE_ENV: 'production',
    ROLE: 'api',
    BUNDLER_MODE: 'pimlico',
    PIMLICO_API_KEY: 'k',
    WEBAUTHN_VALIDATOR_ADDRESS: '0x7ab16Ff354AcB328452F1D445b3Ddee9a91e9e69',
    COOKIE_SECURE: 'true',
    CORS_ORIGINS: 'https://hyvra.example',
  };
  expect(loadConfig(base).config.BUNDLER_MODE).toBe('pimlico');
  expect('PIMLICO_API_KEY' in loadConfig(base).config).toBe(false);
  expect(loadConfig(base).secrets.PIMLICO_API_KEY).toBe('k');
  const fails = (over: Record<string, string>, name: string) => {
    try {
      loadConfig({ ...base, ...over });
      throw new Error('should fail');
    } catch (e) {
      expect(e).toBeInstanceOf(ConfigError);
      expect((e as ConfigError).variables).toContain(name);
    }
  };
  fails({ BUNDLER_MODE: 'alto' }, 'BUNDLER_MODE');
  fails({ PIMLICO_API_KEY: '' }, 'PIMLICO_API_KEY');
  fails({ WEBAUTHN_VALIDATOR_ADDRESS: '' }, 'WEBAUTHN_VALIDATOR_ADDRESS');
  fails({ COOKIE_SECURE: 'false' }, 'COOKIE_SECURE');
  // BACKLOG 51: the overrides and the HyperEVM fork chain are not for production
  fails({ PIMLICO_BASE_URL: 'http://127.0.0.1:8728' }, 'PIMLICO_BASE_URL');
  fails({ HL_API_URL: 'http://127.0.0.1:8852' }, 'HL_API_URL');
  fails({ HYPEREVM_CHAIN_ID: '31338' }, 'HYPEREVM_CHAIN_ID');
  expect(loadConfig({ ...base, HL_API_URL: 'https://hl.example' }).config.HL_API_URL).toBe(
    'https://hl.example',
  );
  // development keeps the local bundler and needs no key
  expect(loadConfig({ BUNDLER_MODE: 'alto' }).config.SPONSOR_TOTAL_BUDGET_USD_MICROS).toBe(50_000_000n);
});

test('unknown job name refused', () => {
  expect(selectJobs([]).map((j) => j.name)).toEqual([...JOB_NAMES]);
  expect(selectJobs(['indexer']).map((j) => j.name)).toEqual(['indexer']);
  expect(() => selectJobs(['indexer', 'no-such-job'])).toThrow(/no-such-job/);
  expect(loadConfig({ WORKER_JOBS: 'indexer, accounts' }).config.WORKER_JOBS).toEqual([
    'indexer',
    'accounts',
  ]);
});

test('PIMLICO_BASE_URL and HL_API_URL: real hosts by default, https only in production (BACKLOG 51)', () => {
  const dev = loadConfig({});
  expect(dev.config.PIMLICO_BASE_URL).toBe('https://api.pimlico.io');
  expect(dev.config.HL_API_URL).toBe('');
  const fork = loadConfig({ PIMLICO_BASE_URL: 'http://127.0.0.1:8728', HL_API_URL: 'http://127.0.0.1:8852' });
  expect(fork.config.PIMLICO_BASE_URL).toBe('http://127.0.0.1:8728');
  expect(fork.config.HL_API_URL).toBe('http://127.0.0.1:8852');
  expect(() => loadConfig({ PIMLICO_BASE_URL: 'not a url' })).toThrow(ConfigError);
  expect(() => loadConfig({ HL_API_URL: 'nope' })).toThrow(ConfigError);
});

test('HYPEREVM_CHAIN_ID 31338 (the HyperEVM fork) is refused in production only (BACKLOG 51.4)', () => {
  expect(loadConfig({ HYPEREVM_CHAIN_ID: '31338' }).config.HYPEREVM_CHAIN_ID).toBe(31338);
  expect(loadConfig({ HYPEREVM_CHAIN_ID: '31338', NODE_ENV: 'test' }).config.HYPEREVM_CHAIN_ID).toBe(31338);
});

test('BACKLOG 56: reload refund cooldown is validated, default 60 minutes', () => {
  expect(loadConfig({}).config.SPONSOR_RELOAD_REFUND_COOLDOWN_MIN).toBe(60);
  expect(
    loadConfig({ SPONSOR_RELOAD_REFUND_COOLDOWN_MIN: '0' }).config.SPONSOR_RELOAD_REFUND_COOLDOWN_MIN,
  ).toBe(0);
  for (const bad of ['-1', '1441', '1.5', 'abc'])
    expect(() => loadConfig({ SPONSOR_RELOAD_REFUND_COOLDOWN_MIN: bad })).toThrow(ConfigError);
});

test('HYVR_TOKEN_ADDRESS is optional and validated', () => {
  expect(loadConfig({}).config.HYVR_TOKEN_ADDRESS).toBe('');
  const addr = `0x${'ab12'.repeat(10)}`;
  expect(loadConfig({ HYVR_TOKEN_ADDRESS: addr }).config.HYVR_TOKEN_ADDRESS).toBe(addr);
  expect(() => loadConfig({ HYVR_TOKEN_ADDRESS: '0x123' })).toThrow(ConfigError);
});

// move2 review 2026-12-10: card supplier settings that must never reach production. Every key below is a FAKE value.
const prod = {
  NODE_ENV: 'production',
  ROLE: 'api',
  BUNDLER_MODE: 'pimlico',
  PIMLICO_API_KEY: 'k',
  WEBAUTHN_VALIDATOR_ADDRESS: '0x7ab16Ff354AcB328452F1D445b3Ddee9a91e9e69',
  COOKIE_SECURE: 'true',
  CORS_ORIGINS: 'https://hyvra.example',
};
const FAKE_SETTLEMENT_KEY = `0x${'11'.repeat(32)}`;
const refusedNames = (env: Record<string, string>): string[] => {
  try {
    loadConfig(env);
  } catch (e) {
    expect(e).toBeInstanceOf(ConfigError);
    for (const v of Object.values(env)) if (v.length > 8) expect((e as Error).message).not.toContain(v);
    return (e as ConfigError).variables;
  }
  return [];
};

test('F4 + F26: production refuses an izipay sandbox key (izpk_test_) in any mode', () => {
  const sandboxKey = 'izpk_test_fake_value_123';
  expect(refusedNames({ ...prod, IZIPAY_API_KEY: sandboxKey })).toContain('IZIPAY_API_KEY');
  expect(
    refusedNames({
      ...prod,
      IZIPAY_MODE: 'live',
      IZIPAY_API_KEY: sandboxKey,
      IZIPAY_CARDHOLDER_EMAIL: 'cards@example.com',
      SETTLEMENT_PRIVATE_KEY: FAKE_SETTLEMENT_KEY,
    }),
  ).toContain('IZIPAY_API_KEY');
  // outside production the sandbox key stays usable (rehearsals, scripts/izipay-sandbox)
  expect(loadConfig({ IZIPAY_MODE: 'live', IZIPAY_API_KEY: sandboxKey }).secrets.IZIPAY_API_KEY).toBe(
    sandboxKey,
  );
  expect(refusedNames({ ...prod, IZIPAY_API_KEY: 'izpk_live_fake_value_123' })).toEqual([]);
});

test('F15 + F28: production with IZIPAY_MODE=live needs the cardholder email, and the settlement key with auto-reload on', () => {
  const live = {
    ...prod,
    IZIPAY_MODE: 'live',
    IZIPAY_API_KEY: 'izpk_live_fake_value_123',
    IZIPAY_CARDHOLDER_EMAIL: 'cards@example.com',
    AUTORELOAD_ENABLED: 'true',
    SETTLEMENT_PRIVATE_KEY: FAKE_SETTLEMENT_KEY,
  };
  expect(refusedNames(live)).toEqual([]);
  expect(refusedNames({ ...live, IZIPAY_CARDHOLDER_EMAIL: '' })).toEqual(['IZIPAY_CARDHOLDER_EMAILS']);
  expect(refusedNames({ ...live, SETTLEMENT_PRIVATE_KEY: '' })).toEqual(['SETTLEMENT_PRIVATE_KEY']);
  expect(refusedNames({ ...live, IZIPAY_CARDHOLDER_EMAIL: '', SETTLEMENT_PRIVATE_KEY: '' }).sort()).toEqual([
    'IZIPAY_CARDHOLDER_EMAILS',
    'SETTLEMENT_PRIVATE_KEY',
  ]);
  // mock mode in production (the launch default) and live mode outside production need neither
  expect(refusedNames(prod)).toEqual([]);
  expect(loadConfig({ IZIPAY_MODE: 'live' }).config.IZIPAY_MODE).toBe('live');
});

test('F7: card issues paid by settlement have a daily count and budget (defaults 10 and 120 USDC)', () => {
  const { config } = loadConfig({});
  // F7 re-review: 50 a day matched izipay's own limit, so a farmer still drained 500 USDC a day from settlement.
  // Until the user pays the issue (docs plan issue-fee-design), the default caps the loss at 10 issues a day.
  expect(config.CARD_ISSUE_DAILY_MAX).toBe(10);
  expect(config.CARD_ISSUE_DAILY_BUDGET_MICROS).toBe(120_000_000n);
  // the budget is exactly the count at the dearest accepted issue (izipay fee plus the most Relay may take)
  expect(config.CARD_ISSUE_DAILY_BUDGET_MICROS).toBe(
    BigInt(config.CARD_ISSUE_DAILY_MAX) *
      (config.IZIPAY_ISSUE_FEE_MICROS + config.RELAY_ISSUE_MAX_FEE_MICROS),
  );
  expect(loadConfig({ CARD_ISSUE_DAILY_MAX: '0' }).config.CARD_ISSUE_DAILY_MAX).toBe(0);
  for (const bad of ['-1', '1.5', 'x', '100001'])
    expect(() => loadConfig({ CARD_ISSUE_DAILY_MAX: bad })).toThrow(ConfigError);
  expect(() => loadConfig({ CARD_ISSUE_DAILY_BUDGET_MICROS: '-1' })).toThrow(ConfigError);
});

test('F3 wiring: the Relay pay window is configurable and the fill start never falls below it', () => {
  const d = loadConfig({}).config;
  expect(d.FILL_MIN_PAY_REMAINING_SEC).toBe(360);
  expect(d.FILL_MIN_REMAINING_SEC).toBe(600);
  // below 360 every first payment would refuse with too_late_to_pay: refuse at load instead
  expect(() => loadConfig({ FILL_MIN_REMAINING_SEC: '300' })).toThrow(ConfigError);
  expect(() => loadConfig({ FILL_MIN_REMAINING_SEC: '400', FILL_MIN_PAY_REMAINING_SEC: '500' })).toThrow(
    ConfigError,
  );
  const c = loadConfig({ FILL_MIN_REMAINING_SEC: '500', FILL_MIN_PAY_REMAINING_SEC: '400' }).config;
  expect([c.FILL_MIN_REMAINING_SEC, c.FILL_MIN_PAY_REMAINING_SEC]).toEqual([500, 400]);
  expect(() => loadConfig({ FILL_MIN_PAY_REMAINING_SEC: '100' })).toThrow(ConfigError);
});

test('F12 wiring: the geofence database settings are declared config names', () => {
  const d = loadConfig({}).config;
  expect(d.GEOIP_DB_PATH).toBe('/var/lib/hyvra-geoip/dbip-country-lite.mmdb');
  expect(d.GEOIP_MAX_AGE_DAYS).toBe(75);
  // unset: the geofence decides by NODE_ENV (fail closed in production)
  expect(d.CARD_GEO_FAIL_CLOSED).toBeNull();
  const c = loadConfig({
    GEOIP_DB_PATH: '/srv/geo.mmdb',
    GEOIP_MAX_AGE_DAYS: '30',
    CARD_GEO_FAIL_CLOSED: 'false',
  }).config;
  expect([c.GEOIP_DB_PATH, c.GEOIP_MAX_AGE_DAYS, c.CARD_GEO_FAIL_CLOSED]).toEqual([
    '/srv/geo.mmdb',
    30,
    false,
  ]);
  expect(loadConfig({ CARD_GEO_FAIL_CLOSED: 'true' }).config.CARD_GEO_FAIL_CLOSED).toBe(true);
  expect(() => loadConfig({ GEOIP_MAX_AGE_DAYS: '0' })).toThrow(ConfigError);
  expect(() => loadConfig({ GEOIP_DB_PATH: '' })).toThrow(ConfigError);
  expect(() => loadConfig({ CARD_GEO_FAIL_CLOSED: 'yes' })).toThrow(ConfigError);
});

test('F12 follow-up: GEOIP_WARN_DAYS (worker alert before the country database goes stale) is a config name', () => {
  expect(loadConfig({}).config.GEOIP_WARN_DAYS).toBe(21);
  expect(loadConfig({ GEOIP_WARN_DAYS: '30' }).config.GEOIP_WARN_DAYS).toBe(30);
  expect(() => loadConfig({ GEOIP_WARN_DAYS: '0' })).toThrow(ConfigError);
});

test('issue fee: auto-reload is off by default', () => {
  expect(loadConfig({}).config.AUTORELOAD_ENABLED).toBe(false);
  expect(loadConfig({ AUTORELOAD_ENABLED: 'true' }).config.AUTORELOAD_ENABLED).toBe(true);
});

test('issue fee: live with auto-reload on needs the settlement key; live with auto-reload off boots without it', () => {
  const live = {
    ...prod,
    IZIPAY_MODE: 'live',
    IZIPAY_API_KEY: 'izpk_live_fake_value_123',
    IZIPAY_CARDHOLDER_EMAILS: 'cards@example.com',
  };
  expect(refusedNames(live)).toEqual([]);
  expect(refusedNames({ ...live, AUTORELOAD_ENABLED: 'true' })).toEqual(['SETTLEMENT_PRIVATE_KEY']);
  expect(
    refusedNames({ ...live, AUTORELOAD_ENABLED: 'true', SETTLEMENT_PRIVATE_KEY: FAKE_SETTLEMENT_KEY }),
  ).toEqual([]);
});

test('issue fee: the email list rules', () => {
  const live = { ...prod, IZIPAY_MODE: 'live', IZIPAY_API_KEY: 'izpk_live_fake_value_123' };
  const d = loadConfig({}).config;
  expect(d.IZIPAY_CARDHOLDER_EMAILS).toEqual([]);
  const c = loadConfig({ IZIPAY_CARDHOLDER_EMAILS: ' a@x.io, -b@x.io ,c@x.io' }).config;
  expect(c.IZIPAY_CARDHOLDER_EMAILS).toEqual([
    { slot: 1, email: 'a@x.io', active: true },
    { slot: 2, email: 'b@x.io', active: false },
    { slot: 3, email: 'c@x.io', active: true },
  ]);
  // the old single email is a list of one
  expect(loadConfig({ IZIPAY_CARDHOLDER_EMAIL: 'one@x.io' }).config.IZIPAY_CARDHOLDER_EMAILS).toEqual([
    { slot: 1, email: 'one@x.io', active: true },
  ]);
  expect(refusedNames({ IZIPAY_CARDHOLDER_EMAILS: 'a@x.io,not-an-email' })).toEqual([
    'IZIPAY_CARDHOLDER_EMAILS',
  ]);
  expect(refusedNames({ IZIPAY_CARDHOLDER_EMAILS: 'a@x.io,A@X.io' })).toEqual(['IZIPAY_CARDHOLDER_EMAILS']);
  expect(refusedNames({ IZIPAY_CARDHOLDER_EMAILS: 'a@x.io,-a@x.io' })).toEqual(['IZIPAY_CARDHOLDER_EMAILS']);
  // live mode needs at least one active entry
  expect(refusedNames(live)).toEqual(['IZIPAY_CARDHOLDER_EMAILS']);
  expect(refusedNames({ ...live, IZIPAY_CARDHOLDER_EMAILS: '-a@x.io' })).toEqual([
    'IZIPAY_CARDHOLDER_EMAILS',
  ]);
  expect(refusedNames({ ...live, IZIPAY_CARDHOLDER_EMAIL: 'a@x.io' })).toEqual([]);
});

test('issue fee: new card pay settings and their defaults', () => {
  const d = loadConfig({}).config;
  expect(d.IZIPAY_CARDS_PER_EMAIL).toBe(0);
  expect(d.CARD_MAX_UNPAID_INVOICES).toBe(25);
  expect(d.CARD_MAX_UNPAID_INVOICES).toBeGreaterThan(d.CARD_ISSUE_DAILY_MAX);
  expect(d.CARD_ISSUE_ACCOUNT_DAILY_MAX).toBe(2);
  expect(d.CARD_PAY_MIN_INVOICE_LEFT_SEC).toBe(600);
  expect(d.CARD_PAY_REVIEW_GRACE_SEC).toBe(1800);
  expect(d.RELAY_TOPUP_MAX_FEE_MICROS).toBe(2_500_000n);
  expect(d.RELAY_TOPUP_MAX_FEE_BPS).toBe(100);
  expect(d.CARD_DIRECT_FEE_ENABLED).toBe(true);
  expect(loadConfig({ CARD_DIRECT_FEE_ENABLED: 'false' }).config.CARD_DIRECT_FEE_ENABLED).toBe(false);
  for (const [k, bad] of [
    ['IZIPAY_CARDS_PER_EMAIL', '-1'],
    ['CARD_MAX_UNPAID_INVOICES', 'x'],
    ['CARD_PAY_MIN_INVOICE_LEFT_SEC', '1.5'],
    ['CARD_PAY_REVIEW_GRACE_SEC', '-5'],
    ['RELAY_TOPUP_MAX_FEE_MICROS', '-1'],
    ['RELAY_TOPUP_MAX_FEE_BPS', '10001'],
    ['CARD_DIRECT_FEE_ENABLED', 'yes'],
  ] as const)
    expect(refusedNames({ [k]: bad })).toEqual([k]);
  // still accepted so an old env file boots, no longer read by the issue path
  expect(loadConfig({ CARD_ISSUE_DAILY_BUDGET_MICROS: '1' }).config.CARD_ISSUE_DAILY_BUDGET_MICROS).toBe(1n);
});

test('issue fee: every new name has a line in env.example', async () => {
  const text = await Bun.file(new URL('../scripts/server/env.example', import.meta.url)).text();
  for (const name of [
    'IZIPAY_CARDHOLDER_EMAILS',
    'IZIPAY_CARDS_PER_EMAIL',
    'CARD_MAX_UNPAID_INVOICES',
    'CARD_ISSUE_ACCOUNT_DAILY_MAX',
    'CARD_PAY_MIN_INVOICE_LEFT_SEC',
    'CARD_PAY_REVIEW_GRACE_SEC',
    'RELAY_TOPUP_MAX_FEE_MICROS',
    'RELAY_TOPUP_MAX_FEE_BPS',
    'CARD_DIRECT_FEE_ENABLED',
    'AUTORELOAD_ENABLED',
  ])
    expect(text).toMatch(new RegExp(`^(#OWNER )?${name}=`, 'm'));
});
