/**
 * Todo 22 R2, R3, R6, R7: the exact scripts/testnet/deploy.sh on an anvil fork of 99801 (started with --chain-id
 * 99801) and throwaway keystores made by make-wallets.sh in a temp HOME, run twice with /bin/bash: the second run
 * skips every finished step and sends no transaction. Then: the post-deploy check fails on a record with one role
 * flipped (R3); fund-bots.sh checks balances first and is safe to re-run (R6); run-services.sh's gas-floor check
 * alerts on a low bot (R7); smoke.ts runs every step for real on the fork, including the FeeSplitter crank.
 * Reads the public 99801 RPC only as the fork source; nothing is broadcast there.
 *   bun test ./test/testnet/deploy-rehearsal.int.test.ts   (from app/; needs contracts/out: forge build)
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  BACKEND,
  cast,
  PORT_BASE,
  run,
  startAnvil,
  TEST_PASSWORD,
  TESTNET_RPC_UPSTREAM,
  tempHome,
} from './helpers';

const RECORD = join(BACKEND, 'app/deployments/99801-fork.json');
const t = tempHome();
let fork: Awaited<ReturnType<typeof startAnvil>>;
let env: Record<string, string>;
const roles = () => readFileSync(join(t.home, '.hyvra/roles-99801.env'), 'utf8');
const addr = (name: string) =>
  (roles().match(new RegExp(`^${name}=(0x[0-9a-fA-F]{40})$`, 'm')) as string[])[1] as string;
const arm = () => {
  mkdirSync(join(t.home, '.hyvra'), { recursive: true });
  writeFileSync(join(t.home, '.hyvra/armed-99801'), '');
};

beforeAll(async () => {
  rmSync(RECORD, { force: true });
  fork = await startAnvil(PORT_BASE, [
    '--fork-url',
    TESTNET_RPC_UPSTREAM,
    '--chain-id',
    '99801',
    '--hardfork',
    'cancun',
  ]);
  env = { HOME: t.home, HYVRA_TESTNET_RPC: fork.rpc };
  const w = run('make-wallets.sh', [], env, `${TEST_PASSWORD}\n${TEST_PASSWORD}\n`);
  if (w.code !== 0) throw new Error(w.out);
  cast(['rpc', 'anvil_setBalance', addr('DEPLOYER'), '0x56BC75E2D63100000', '--rpc-url', fork.rpc]); // 100 HYPE
}, 180_000);
afterAll(() => {
  fork?.stop();
  rmSync(RECORD, { force: true });
  t.done();
});

describe('R2 deploy.sh on a fork of 99801, twice', () => {
  test('first run deploys, checks, reads back the testnet params and disarms', () => {
    arm();
    const r = run('deploy.sh', [], { ...env, HYVRA_ARMED_TESTNET: '1' }, `${TEST_PASSWORD}\n`);
    expect(r.out).toContain('[6] deployed: 11 transactions');
    expect(r.out).toContain('[7] post-deploy check OK');
    expect(r.out).toContain(
      '[8] params on chain: veto window 600 s, link-change delay 3600 s, escrow timeout 900 s',
    );
    expect(r.code).toBe(0);
    expect(existsSync(join(t.home, '.hyvra/armed-99801'))).toBe(false);
    expect(existsSync(RECORD)).toBe(true);
  }, 300_000);

  test('second run skips every finished step and sends nothing', () => {
    arm();
    const before = cast(['block-number', '--rpc-url', fork.rpc]);
    const nonce = cast(['nonce', addr('DEPLOYER'), '--rpc-url', fork.rpc]);
    const r = run('deploy.sh', [], { ...env, HYVRA_ARMED_TESTNET: '1' }, '');
    expect(r.code).toBe(0);
    expect(r.out).toContain('[4] skip: record');
    expect(r.out).toContain('[5] skip: gas estimate');
    expect(r.out).toContain('[6] skip: deploy');
    expect(r.out).toContain('[7] post-deploy check OK');
    expect(r.out).not.toContain('Password');
    expect(cast(['block-number', '--rpc-url', fork.rpc])).toBe(before);
    expect(cast(['nonce', addr('DEPLOYER'), '--rpc-url', fork.rpc])).toBe(nonce);
  }, 300_000);
});

test('R3 the post-deploy check fails when one role differs from the record', () => {
  const rec = JSON.parse(readFileSync(RECORD, 'utf8')) as { phase1: { args: Record<string, unknown> } };
  rec.phase1.args.filler = addr('BOT_sponsor');
  const flipped = join(t.home, 'flipped.json');
  writeFileSync(flipped, JSON.stringify(rec));
  const r = spawnSync(
    process.execPath,
    ['run', 'scripts/verify-deploy.ts', '--rpc', fork.rpc, '--manifest', flipped, '--allow-eoa-roles'],
    { cwd: join(BACKEND, 'app'), encoding: 'utf8', timeout: 120_000 },
  );
  expect(r.status).toBe(1);
  expect(`${r.stdout}${r.stderr}`).toMatch(/MISMATCH .*filler/i);
}, 120_000);

describe('R6 fund-bots.sh and R7 gas floor', () => {
  test('R7 a bot below 6 h of burn produces the alert line', () => {
    const r = run('run-services.sh', ['--only', 'gas-floor', '--once'], env);
    expect(r.code).toBe(0);
    expect(r.out).toMatch(
      /ALERT gas floor: keeper 0x[0-9a-fA-F]{40} holds 0\.000000 HYPE, below 6 h of burn/,
    );
  }, 120_000);

  test('R6 first run funds every bot, second run skips them all and sends nothing', () => {
    let r = run('fund-bots.sh', [], env, `${TEST_PASSWORD}\n`);
    expect(r.code).toBe(0);
    for (const b of ['filler', 'poster', 'runner', 'keeper', 'bundler', 'sponsor'])
      expect(r.out).toContain(`sent: ${b} `);
    const before = cast(['block-number', '--rpc-url', fork.rpc]);
    r = run('fund-bots.sh', [], env, '');
    expect(r.code).toBe(0);
    expect(r.out).toContain('[2] skip: every bot is at its target');
    expect(r.out).not.toContain('Password');
    expect(cast(['block-number', '--rpc-url', fork.rpc])).toBe(before);
    r = run('run-services.sh', ['--only', 'gas-floor', '--once'], env);
    expect(r.out).toContain('0 below 6 h');
  }, 300_000);
});

test('smoke.ts runs every step for real on the fork (non-dry-run crank) and --resume skips them', () => {
  const smoke = (args: string[], input: string) =>
    spawnSync(process.execPath, ['run', 'scripts/testnet/smoke.ts', ...args], {
      cwd: BACKEND,
      env: { PATH: '/usr/bin:/bin', ...env },
      input,
      encoding: 'utf8',
      timeout: 300_000,
    });
  let r = smoke([], `${TEST_PASSWORD}\n`);
  expect(`${r.stdout}${r.stderr}`).toContain('smoke: 7 of 7 steps ok on chain 99801');
  expect(r.stdout).toMatch(/ok: crank FeeSplitter\.split 0x[0-9a-f]{64} gas \d+/);
  r = smoke(['--resume'], '');
  expect(r.status).toBe(0);
  expect(r.stdout).toContain('skip: crank FeeSplitter.split (done earlier)');
}, 300_000);
