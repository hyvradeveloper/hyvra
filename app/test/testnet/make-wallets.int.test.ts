/**
 * Todo 22 R4: make-wallets.sh never prints a private key or the password and never overwrites a keystore. Runs with
 * HOME pointed at a temp dir; the password is piped to the script's hidden prompt (test-only throwaway keystores).
 *   bun test test/testnet/make-wallets.int.test.ts   (from app/)
 */
import { afterAll, describe, expect, test } from 'bun:test';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { run, TEST_PASSWORD, tempHome } from './helpers';

const t = tempHome();
afterAll(() => t.done());
const NAMES = ['deployer', 'filler', 'poster', 'runner', 'keeper', 'bundler', 'sponsor'];
const ks = (n: string) => join(t.home, '.foundry/keystores', `hyvra-testnet-${n}`);
const key32 = /0x[0-9a-fA-F]{64}/;

describe('R4 make-wallets.sh', () => {
  test('two different passwords: nothing is created', () => {
    const r = run('make-wallets.sh', [], { HOME: t.home }, `${TEST_PASSWORD}\nother\n`);
    expect(r.code).not.toBe(0);
    expect(r.out).toContain('the two passwords differ');
    expect(NAMES.some((n) => existsSync(ks(n)))).toBe(false);
  });

  test('makes seven keystores, prints addresses only, backs them up, writes the roles file', () => {
    const r = run('make-wallets.sh', [], { HOME: t.home }, `${TEST_PASSWORD}\n${TEST_PASSWORD}\n`);
    expect(r.code).toBe(0);
    expect(r.out).not.toMatch(key32);
    expect(r.out).not.toContain(TEST_PASSWORD);
    for (const n of NAMES) {
      expect(existsSync(ks(n))).toBe(true);
      expect(r.out).toMatch(new RegExp(`made: hyvra-testnet-${n} address 0x[0-9a-fA-F]{40} `));
    }
    const backups = readdirSync(join(t.home, 'Desktop'));
    expect(backups.length).toBe(1);
    expect(readdirSync(join(t.home, 'Desktop', backups[0] as string)).length).toBe(7);
    const roles = readFileSync(join(t.home, '.hyvra/roles-99801.env'), 'utf8');
    expect(roles).toMatch(/^DEPLOYER=0x[0-9a-fA-F]{40}$/m);
    expect(roles).toMatch(/^BOT_keeper=0x[0-9a-fA-F]{40}$/m);
    expect(roles).not.toMatch(key32);
  });

  test('a second run skips every name and leaves each keystore byte-identical', () => {
    const before = NAMES.map((n) => readFileSync(ks(n), 'utf8'));
    const r = run('make-wallets.sh', [], { HOME: t.home }, `${TEST_PASSWORD}\n${TEST_PASSWORD}\n`);
    expect(r.code).toBe(0);
    for (const n of NAMES) expect(r.out).toContain(`skip: hyvra-testnet-${n} exists`);
    expect(NAMES.map((n) => readFileSync(ks(n), 'utf8'))).toEqual(before);
    expect(r.out).not.toMatch(key32);
  });

  test('a wrong password for existing keystores stops without touching them', () => {
    const before = readFileSync(ks('deployer'), 'utf8');
    const r = run('make-wallets.sh', [], { HOME: t.home }, 'wrong-one\nwrong-one\n');
    expect(r.code).not.toBe(0);
    expect(r.out).toContain('exists with another password');
    expect(readFileSync(ks('deployer'), 'utf8')).toBe(before);
  });
});
