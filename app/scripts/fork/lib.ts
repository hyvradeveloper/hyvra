/**
 * Todo 20a: shared helpers for the fork scripts (scripts/fork/*.sh call these through bun). Fork only: every entry
 * refuses a chain id other than 31337 (Elysium fork) or 31338 (HyperEVM fork) before it writes anything.
 * Paths: backend/.fork (gitignored) holds logs, pids, steps, anvil's config dump (its well-known test keys, mode 600)
 * and the generated backend.env.fork. Keys are read from those files and never printed.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { Address, Hex } from 'viem';

export const BACKEND = join(dirname(new URL(import.meta.url).pathname), '..', '..', '..');
export const FORK_DIR = join(BACKEND, '.fork');
export const STEPS_DIR = join(FORK_DIR, 'steps');
export const RECORD = join(BACKEND, 'app', 'deployments', '31337-fork.json');

/** Chain facts (docs/research/chain-facts.md, VERIFIED 2026-12-07; F19, F20, F28). */
export const FACTS = {
  usdc: '0xb47c4C8F73F009CC0C0d3f92B388d13E293F0B65',
  whype: '0xbA876237B0F021A6c6D852d6c26E107997cC5E81',
  khype: '0x248888d396a546a69a188f3deb476964e581e9d0',
  kernelFactory: '0x2577507b78c2008Ff367261CB6285d44ba5eF2E9',
  entryPoint: '0x0000000071727De22E5E9d8BAf0edAc6f37da032',
  kyberRouter: '0x6131B5fae19EA4f9D964eAc0408E4408b66337b5',
  webauthnValidator: '0x7ab16Ff354AcB328452F1D445b3Ddee9a91e9e69',
  p256Verifier: '0xc2b78104907F722DABAc4C69f826a522B2754De4',
  /** RIP-7212 precompile address. */
  p256Precompile: '0x0000000000000000000000000000000000000100',
  /** ArbSys precompile (F28): anvil lacks it; the shim returns NUMBER for arbBlockNumber(). */
  arbSys: '0x0000000000000000000000000000000000000064',
  arbSysShim: '0x435f5260205ff3',
} as const;

export const ELY_CHAIN = 31337;
export const HEVM_CHAIN = 31338;

/** Fills unset port variables from scripts/fork/ports.<FORK_PORTS>.env, then ports.env (same rule as the shell). */
function loadPorts(): void {
  const dir = join(BACKEND, 'scripts', 'fork');
  const files = [process.env.FORK_PORTS ? `ports.${process.env.FORK_PORTS}.env` : '', 'ports.env'].filter(
    Boolean,
  );
  for (const f of files) {
    const p = join(dir, f);
    if (!existsSync(p)) throw new Error(`no ${p}`);
    for (const m of readFileSync(p, 'utf8').matchAll(/\$\{(\w+):=([^}]*)\}/g))
      if (!process.env[m[1] as string]) process.env[m[1] as string] = m[2];
  }
}
loadPorts();

export function env(name: string): string {
  const v = process.env[name];
  if (!v) throw new Error(`${name} is not set (source scripts/fork/ports.env first)`);
  return v;
}

export const elyUrl = () => `http://127.0.0.1:${env('ELY_FORK')}`;
export const hevmUrl = () => `http://127.0.0.1:${env('HEVM_FORK')}`;

let rpcId = 0;
/** JSON-RPC with retries: the public upstream behind the fork times out under load (a timeout, not a bug). */
export async function rpc<T = unknown>(
  url: string,
  method: string,
  params: unknown[] = [],
  tries = 4,
): Promise<T> {
  let last: unknown;
  for (let i = 0; i < tries; i++) {
    try {
      const res = await fetch(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: ++rpcId, method, params }),
        signal: AbortSignal.timeout(60_000),
      });
      const j = (await res.json()) as { result?: T; error?: { message: string; data?: unknown } };
      if (j.error) {
        const e = new Error(`${method}: ${j.error.message}`);
        (e as Error & { rpc?: boolean }).rpc = true;
        throw e;
      }
      return j.result as T;
    } catch (err) {
      last = err;
      if (
        (err as Error & { rpc?: boolean }).rpc &&
        !/timeout|timed out|429|rate/i.test((err as Error).message)
      )
        throw err;
      await Bun.sleep(1000 * (i + 1));
    }
  }
  throw last;
}

/** Refuses anything but a local anvil with the expected chain id. */
export async function assertFork(url: string, chainId: number): Promise<void> {
  if (!/^http:\/\/127\.0\.0\.1:\d+$/.test(url)) throw new Error(`refused: ${url} is not a local fork`);
  const id = Number(await rpc<string>(url, 'eth_chainId'));
  if (id !== chainId) throw new Error(`refused: chain id ${id}, expected ${chainId}`);
  await rpc(url, 'anvil_nodeInfo');
}

type AnvilConfig = { available_accounts: string[]; private_keys: string[] };
/** Anvil's default accounts as written by `anvil --config-out` (public test keys; fork only, never printed). */
export function anvilAccounts(): { address: Address; key: Hex }[] {
  const c = JSON.parse(readFileSync(join(FORK_DIR, 'anvil-ely.json'), 'utf8')) as AnvilConfig;
  return c.available_accounts.map((a, i) => ({ address: a as Address, key: c.private_keys[i] as Hex }));
}

export type ForkRecord = {
  deployBlock: number;
  phase1: { addresses: Record<string, Address>; args: Record<string, string | boolean> };
  forkVerifyingPaymaster?: Address;
};
export const readRecord = (): ForkRecord => JSON.parse(readFileSync(RECORD, 'utf8')) as ForkRecord;

export function stepDone(name: string): string | null {
  const p = join(STEPS_DIR, `${name}.done`);
  return existsSync(p) ? readFileSync(p, 'utf8') : null;
}
export function markStep(name: string, value = 'ok'): void {
  mkdirSync(STEPS_DIR, { recursive: true });
  writeFileSync(join(STEPS_DIR, `${name}.done`), value);
}

export const toHex = (n: bigint): Hex => `0x${n.toString(16)}` as Hex;
