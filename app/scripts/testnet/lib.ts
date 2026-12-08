/**
 * Todo 22: shared helpers for smoke.ts and report.ts on Elysium testnet 99801. Every chain call goes through
 * ~/.foundry/bin/cast by absolute path; nothing here prints a key or a password.
 */
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';

export const CHAIN = 99801;
export const BACKEND = resolve(import.meta.dir, '../../..');
export const CAST = join(homedir(), '.foundry/bin/cast');
export const RPC = process.env.HYVRA_TESTNET_RPC ?? 'https://testnet-rpc.elysium.kinetiq.xyz';
export const FORK = /^http:\/\/127\.0\.0\.1:\d+/.test(RPC);
export const RUN_DIR = join(homedir(), '.hyvra/testnet-run');
export const STATE = join(RUN_DIR, FORK ? 'smoke-fork.json' : 'smoke.json');
export const KEYSTORES = join(homedir(), '.foundry/keystores');
/** No 99801 explorer URL was verified (2026-12-08: none answered); set HYVRA_TESTNET_EXPLORER to link hashes. */
export const EXPLORER = process.env.HYVRA_TESTNET_EXPLORER ?? '';

export function cast(args: string[], input?: string): string {
  const r = spawnSync(CAST, args, { encoding: 'utf8', timeout: 120_000, input });
  if (r.status !== 0)
    throw new Error(`cast ${args[0]} failed: ${(r.stderr || r.stdout).trim().split('\n').pop()}`);
  return r.stdout.trim();
}

/** R8: the RPC must answer 99801; called before every send. */
export function assertChain(): void {
  const live = cast(['chain-id', '--rpc-url', RPC]);
  if (live !== String(CHAIN)) throw new Error(`refused: RPC chain id is ${live}, expected ${CHAIN}`);
}

export function recordPath(): string {
  return join(BACKEND, 'app/deployments', FORK ? '99801-fork.json' : '99801.json');
}

export type Row = {
  step: string;
  status: 'ok' | 'skip' | 'fail';
  tx?: string;
  gas?: number;
  note?: string;
  at: string;
};
export type State = { chainId: number; rpc: string; record: string; tag?: string; rows: Row[] };

export function loadState(): State | null {
  return existsSync(STATE) ? (JSON.parse(readFileSync(STATE, 'utf8')) as State) : null;
}
export function saveState(s: State): void {
  mkdirSync(RUN_DIR, { recursive: true, mode: 0o700 });
  writeFileSync(STATE, `${JSON.stringify(s, null, 2)}\n`);
}

/** Address of a role or bot from ~/.hyvra/roles-99801.env (addresses only). */
export function role(name: string): `0x${string}` {
  const f = join(homedir(), '.hyvra/roles-99801.env');
  const line = readFileSync(f, 'utf8')
    .split('\n')
    .find((l) => l.startsWith(`${name}=`));
  const v = line?.slice(name.length + 1).trim();
  if (!v || !/^0x[0-9a-fA-F]{40}$/.test(v)) throw new Error(`${name} missing from ${f}`);
  return v as `0x${string}`;
}
