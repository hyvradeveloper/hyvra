import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { countAccessLog, countChain, EVENTS, resolveAddresses } from './usage-report';

const A = '0x00000000000000000000000000000000000000a1';
const B = '0x00000000000000000000000000000000000000b2';
const T = '0x00000000000000000000000000000000000000ee';
const ex = { wallets: new Set([T]), ips: new Set(['192.0.2.10', '2001:db8::10']) };

describe('usage report (crypto-token-utility #1, #11)', () => {
  test('users are distinct accounts across user-facing events, our wallets left out', () => {
    const c = countChain(
      [
        { kind: 'accountCreated', account: A, block: 5n, tx: '0x1' },
        { kind: 'reload', account: A, block: 6n, tx: '0x2' },
        { kind: 'reload', account: A, block: 7n, tx: '0x3' },
        { kind: 'stake', account: B, block: 3n, tx: '0x4' },
        { kind: 'accountCreated', account: T, block: 1n, tx: '0x5' },
      ],
      ex,
    );
    expect(c.users).toEqual([A, B]);
    expect(c.excludedAccounts).toEqual([T]);
    expect(c.perKind.reload).toEqual({ events: 2, accounts: 1, excludedEvents: 0 });
    expect(c.perKind.accountCreated).toEqual({ events: 1, accounts: 1, excludedEvents: 1 });
    expect(c.firstSeen[A]).toBe(5n);
  });

  test('access log: our IPs (v4, v6) and loopback left out; rotation noted', () => {
    const l = (ts: number, ip: string, uri = '/trpc/account.get') =>
      JSON.stringify({ ts, request: { client_ip: ip, uri } });
    const text = [
      l(100, '192.0.2.10'),
      l(101, '2001:DB8::10'),
      l(102, '::1'),
      l(103, '198.51.100.1', '/trpc/auth.verify'),
      l(104, '198.51.100.1'),
      'junk',
    ].join('\n');
    const r = countAccessLog(text, ex, new Date(50_000));
    expect([r.ips, r.requests, r.signIns, r.excludedRequests, r.lines, r.parsed]).toEqual([1, 2, 1, 3, 6, 5]);
    expect(r.coverageNote).toContain('rotated');
    expect(countAccessLog(text, ex, new Date(103_500)).requests).toBe(1);
  });

  test('addresses come from the deployment record keys, flags win', () => {
    const r = resolveAddresses({ staking: B });
    expect(r.addr.stake?.toLowerCase()).toBe(B);
    expect(r.addr.reload).toBeUndefined();
  });

  test('events match the generated ABIs', () => {
    expect(Object.values(EVENTS).map((e) => e.name)).toEqual([
      'NumberRegistered',
      'Opened',
      'Staked',
      'Claimed',
      'Linked',
      'PolicyInstalled',
    ]);
  });

  test('reads only: no signing or sending in the report script', () => {
    const src = readFileSync(join(import.meta.dir, 'usage-report.ts'), 'utf8');
    for (const bad of [
      'sendTransaction',
      'writeContract',
      'privateKey',
      'WalletClient',
      'writeFileSync',
      'eth_send',
    ]) {
      expect(src.includes(bad)).toBe(false);
    }
  });
});
