/**
 * Todo 22 test helpers: a throwaway HOME (its .foundry/bin links to the real foundry tools, so the scripts' absolute
 * ~/.foundry/bin paths still resolve), local anvils started and stopped by PID, and a runner for the testnet scripts
 * under /bin/bash. Nothing here touches 99801 or 99901: every RPC is http://127.0.0.1:<port>.
 */
import { type ChildProcess, spawn, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

export const BACKEND = resolve(import.meta.dir, '../../..');
export const TESTNET = join(BACKEND, 'scripts/testnet');
const BIN = join(homedir(), '.foundry/bin');
export const CAST = join(BIN, 'cast');
export const TESTNET_RPC_UPSTREAM = 'https://testnet-rpc.elysium.kinetiq.xyz';
// Test-only password for throwaway keystores made inside a temp HOME (never a real wallet).
export const TEST_PASSWORD = 'throwaway-test-only';

export function tempHome(): { home: string; done: () => void } {
  const home = mkdtempSync(join(tmpdir(), 'hyvra-tn-home-'));
  mkdirSync(join(home, '.foundry'), { recursive: true });
  symlinkSync(BIN, join(home, '.foundry/bin'));
  return { home, done: () => rmSync(home, { recursive: true, force: true }) };
}

export function run(
  script: string,
  args: string[],
  env: Record<string, string>,
  input = '',
  timeout = 300_000,
): { code: number | null; out: string } {
  const r = spawnSync('/bin/bash', [join(TESTNET, script), ...args], {
    cwd: BACKEND,
    env: { PATH: '/usr/bin:/bin:/usr/sbin:/sbin', TMPDIR: tmpdir(), ...env },
    input,
    encoding: 'utf8',
    timeout,
  });
  return { code: r.status, out: `${r.stdout}\n${r.stderr}` };
}

export function cast(args: string[]): string {
  const r = spawnSync(CAST, args, { encoding: 'utf8', timeout: 60_000 });
  if (r.status !== 0) throw new Error(`cast ${args[0]} failed: ${r.stderr}`);
  return r.stdout.trim();
}

/** Starts anvil on a port; resolves once it answers. Stopped by PID only (never a pattern). */
export async function startAnvil(port: number, extra: string[]): Promise<{ rpc: string; stop: () => void }> {
  const rpc = `http://127.0.0.1:${port}`;
  const p: ChildProcess = spawn(join(BIN, 'anvil'), ['--port', String(port), '--silent', ...extra], {
    stdio: 'ignore',
  });
  const stop = () => {
    if (p.pid && p.exitCode === null) p.kill('SIGTERM');
  };
  for (let i = 0; i < 120; i++) {
    const r = spawnSync(CAST, ['chain-id', '--rpc-url', rpc], { encoding: 'utf8', timeout: 5_000 });
    if (r.status === 0) return { rpc, stop };
    await Bun.sleep(500);
  }
  stop();
  throw new Error(`anvil on ${port} did not start`);
}

export const PORT_BASE = Number(process.env.TESTNET_TEST_PORT ?? 8685);
