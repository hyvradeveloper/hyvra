import { describe, expect, test } from 'bun:test';
import { providerBaseAllowed } from './provider';

// BACKLOG 55: the fork's izipay mock (plain http on loopback) is reachable only outside production on a fork chain.
describe('providerBaseAllowed', () => {
  const dev = (chainId: number) => ({ nodeEnv: 'development', chainId });
  const prod = (chainId: number) => ({ nodeEnv: 'production', chainId });

  test('https is always allowed', () => {
    expect(providerBaseAllowed(new URL('https://izipay.me/api/v1'), prod(99901))).toBe(true);
    expect(providerBaseAllowed(new URL('https://izipay.me/api/v1'), dev(31337))).toBe(true);
  });

  test('http loopback is allowed on fork chain ids outside production', () => {
    for (const host of ['http://127.0.0.1:8851', 'http://localhost:8851/api/v1'])
      for (const id of [31337, 31338]) {
        expect(providerBaseAllowed(new URL(host), dev(id))).toBe(true);
        expect(providerBaseAllowed(new URL(host), { nodeEnv: 'test', chainId: id })).toBe(true);
      }
  });

  test('production still requires https, even on a fork chain id', () => {
    expect(providerBaseAllowed(new URL('http://127.0.0.1:8851'), prod(31337))).toBe(false);
    expect(providerBaseAllowed(new URL('http://localhost:8851'), prod(31338))).toBe(false);
  });

  test('http is refused on real chains and for non-loopback hosts', () => {
    expect(providerBaseAllowed(new URL('http://127.0.0.1:8851'), dev(99901))).toBe(false);
    expect(providerBaseAllowed(new URL('http://127.0.0.1:8851'), dev(99801))).toBe(false);
    expect(providerBaseAllowed(new URL('http://izipay.me/api/v1'), dev(31337))).toBe(false);
    expect(providerBaseAllowed(new URL('http://10.0.0.5:8851'), dev(31337))).toBe(false);
    expect(providerBaseAllowed(new URL('http://127.0.0.1.evil.example'), dev(31337))).toBe(false);
    expect(providerBaseAllowed(new URL('ftp://127.0.0.1/x'), dev(31337))).toBe(false);
  });
});
