import { expect, test } from 'bun:test';
import { ConfigError, loadConfig } from './config';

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
