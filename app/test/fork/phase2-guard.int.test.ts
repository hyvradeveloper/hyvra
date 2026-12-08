/**
 * Todo 23 R7: the owner's phase-2 wrapper (contracts/script/owner/deploy.sh --phase 2) refuses a chain other than
 * 99901, 99801 or 31337, refuses mainnet unless armed (ALLOW_BROADCAST + ALLOW_MAINNET + ~/.hyvra/ARMED + typed chain
 * id), and reads the CA's name, symbol, decimals and code size FIRST, stopping on any mismatch with what the owner
 * typed. The token checks run against a local anvil fork of Elysium (env PHASE2_FORK_RPC, default
 * http://127.0.0.1:$ELY_FORK); a mock token is deployed there by anvil's own unlocked dev account. Nothing is
 * broadcast anywhere else: every run stops before stage 4 (no phase-1 fork record) or at a guard.
 *   bun test test/fork/phase2-guard.int.test.ts   (from app/)
 */
import { describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { forkHealthy } from '../fork';

const BACKEND = resolve(import.meta.dir, '../../..');
const DEPLOY = join(BACKEND, 'contracts/script/owner/deploy.sh');
const CAST = join(homedir(), '.foundry/bin/cast');
const RPC = process.env.PHASE2_FORK_RPC ?? `http://127.0.0.1:${process.env.ELY_FORK ?? '18545'}`;
// anvil's dev account 0 (an address only; anvil signs for it with --unlocked on a local fork)
const DEV = '0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266';
const BURN_KEEPER = '0x70997970C51812dc3A010C7d01b50e0d17dc79C8';

function deploy(args: string[], env: Record<string, string>, input = '') {
  const r = spawnSync('/bin/bash', [DEPLOY, ...args], {
    cwd: join(BACKEND, 'contracts'),
    env: {
      PATH: '/usr/bin:/bin:/usr/sbin:/sbin',
      HOME: process.env.HOME ?? homedir(),
      BURN_KEEPER,
      DEPLOYER: DEV,
      ...env,
    },
    input,
    encoding: 'utf8',
    timeout: 60_000,
  });
  return { code: r.status, out: `${r.stdout}\n${r.stderr}` };
}

function cast(args: string[]): string {
  const r = spawnSync(CAST, args, { encoding: 'utf8', timeout: 60_000 });
  if (r.status !== 0) throw new Error(`cast ${args[0]} failed: ${r.stderr}`);
  return r.stdout.trim();
}

describe('phase-2 wrapper: offline guards', () => {
  test('refuses a chain other than 99901, 99801, 31337', () => {
    const r = deploy(['--phase', '2', '--chain', '1', '--anvil-key-for-tests'], { HYVR_TOKEN: DEV });
    expect(r.code).not.toBe(0);
    expect(r.out).toContain('refused: --chain must be 99901, 99801 or 31337');
  });

  test('refuses mainnet unless armed (env flags, then the flag file)', () => {
    const base = ['--phase', '2', '--chain', '99901', '--rpc', 'https://rpc.invalid', '--account', 'x'];
    let r = deploy(base, { HYVR_TOKEN: DEV });
    expect(r.code).not.toBe(0);
    expect(r.out).toContain('refused: set ALLOW_BROADCAST=1');
    r = deploy(base, { HYVR_TOKEN: DEV, ALLOW_BROADCAST: '1' });
    expect(r.out).toContain('refused: set ALLOW_MAINNET=1');
    const armed = existsSync(join(homedir(), '.hyvra/ARMED'));
    if (!armed) {
      // the real flag file is the owner's; never created here
      r = deploy(base, { HYVR_TOKEN: DEV, ALLOW_BROADCAST: '1', ALLOW_MAINNET: '1' });
      expect(r.code).not.toBe(0);
      expect(r.out).toContain('refused: mainnet is not armed');
    }
  });
});

const healthy = await forkHealthy(RPC);
const recordExists = existsSync(join(BACKEND, 'app/deployments/99901-fork.json'));

describe.skipIf(!healthy)('phase-2 wrapper: CA checks on the fork', () => {
  const art = JSON.parse(
    readFileSync(join(BACKEND, 'contracts/out/MockERC20.sol/MockERC20.json'), 'utf8'),
  ) as {
    bytecode: { object: string };
  };
  const chain = healthy ? cast(['chain-id', '--rpc-url', RPC]) : '';
  let token = '';
  const ensureToken = () => {
    if (token) return token;
    const rcpt = JSON.parse(
      cast([
        'send',
        '--unlocked',
        '--from',
        DEV,
        '--rpc-url',
        RPC,
        '--json',
        '--create',
        art.bytecode.object,
        'constructor(string,string,uint8)',
        'Hyvra',
        'HYVR',
        '9',
      ]),
    ) as { contractAddress: string };
    token = rcpt.contractAddress;
    cast([
      'send',
      '--unlocked',
      '--from',
      DEV,
      '--rpc-url',
      RPC,
      token,
      'mint(address,uint256)',
      DEV,
      '1000000000000000000',
    ]);
    return token;
  };
  const args = () => ['--phase', '2', '--chain', chain, '--fork-url', RPC, '--anvil-key-for-tests'];
  const typed = { HYVR_NAME: 'Hyvra', HYVR_SYMBOL: 'HYVR', HYVR_DECIMALS: '9' };

  test('stops on a symbol the owner did not type', () => {
    const r = deploy(args(), { HYVR_TOKEN: ensureToken(), ...typed, HYVR_SYMBOL: 'HYVRA' });
    expect(r.code).not.toBe(0);
    expect(r.out).toContain("refused: HYVR_TOKEN symbol is 'HYVR', you typed 'HYVRA'");
    expect(r.out).not.toContain('[3]');
  });

  test('stops on a name or decimals mismatch', () => {
    let r = deploy(args(), { HYVR_TOKEN: ensureToken(), ...typed, HYVR_NAME: 'Hyvra Token' });
    expect(r.out).toContain("refused: HYVR_TOKEN name is 'Hyvra', you typed 'Hyvra Token'");
    r = deploy(args(), { HYVR_TOKEN: ensureToken(), ...typed, HYVR_DECIMALS: '18' });
    expect(r.code).not.toBe(0);
    expect(r.out).toContain('refused: HYVR_TOKEN decimals is 9, you typed 18');
  });

  test('stops on a code size mismatch, and on an address without code', () => {
    let r = deploy(args(), { HYVR_TOKEN: ensureToken(), ...typed, HYVR_CODESIZE: '1' });
    expect(r.out).toMatch(/refused: HYVR_TOKEN code size is \d+, you typed 1/);
    // a fresh random address (anvil's dev accounts carry EIP-7702 code on Elysium, so they are not code-free)
    const fresh = `0x${[...crypto.getRandomValues(new Uint8Array(20))].map((b) => b.toString(16).padStart(2, '0')).join('')}`;
    r = deploy(args(), { HYVR_TOKEN: fresh, ...typed });
    expect(r.code).not.toBe(0);
    expect(r.out).toContain('refused: no code at HYVR_TOKEN');
  });

  test('asks at a prompt when the owner gave no values, then checks them', () => {
    const r = deploy(args(), { HYVR_TOKEN: ensureToken() }, 'Hyvra\nHYVX\n9\n');
    expect(r.out).toContain('Token symbol as /token sent it:');
    expect(r.out).toContain("refused: HYVR_TOKEN symbol is 'HYVR', you typed 'HYVX'");
  });

  test.skipIf(recordExists)('a matching CA passes stage 3 (then stops: no phase-1 fork record here)', () => {
    const size = cast(['codesize', ensureToken(), '--rpc-url', RPC]);
    const r = deploy(args(), { HYVR_TOKEN: ensureToken(), ...typed, HYVR_CODESIZE: size });
    expect(r.out).toContain("name 'Hyvra', symbol HYVR, decimals 9");
    expect(r.out).toContain('(matches)');
    expect(r.out).toContain('[3] code present');
    expect(r.out).toContain('refused: no phase 1 record');
    expect(r.code).not.toBe(0);
  });
});
