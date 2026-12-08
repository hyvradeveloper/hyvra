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
