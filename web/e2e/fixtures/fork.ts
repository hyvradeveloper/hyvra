import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import path from "node:path";

/**
 * Controls on the running fork for the browser pass: fund, warp, the mock card supplier (its state lives in Redis db
 * FORK_REDIS_DB under cards:mock:izipay:mock:fork:*), the database (read only) and the worker's reward-run helper.
 * Everything targets this lane's fork (ports from scripts/fork/ports.lane-backend.env).
 */
const ROOT = path.resolve(__dirname, "../../..");
const ELY = `http://127.0.0.1:${process.env.ELY_FORK ?? "8605"}`;
const DB = process.env.FORK_DB ?? "hyvra_backend_test";
const REDIS_DB = process.env.FORK_REDIS_DB ?? "6";
const BUN = process.env.BUN ?? "/opt/homebrew/bin/bun";
const env = { ...process.env, FORK_PORTS: process.env.FORK_PORTS ?? "lane-backend", PATH: `${process.env.HOME}/.foundry/bin:/opt/homebrew/bin:${process.env.PATH}` };
export const API = `http://localhost:${process.env.WEB ?? "8860"}/api`;

async function rpc<T>(method: string, params: unknown[] = []): Promise<T> {
  const r = await fetch(ELY, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) });
  const j = (await r.json()) as { result?: T; error?: { message: string } };
  if (j.error) throw new Error(`${method}: ${j.error.message}`);
  return j.result as T;
}

const sh = (cmd: string, args: string[], cwd = ROOT) => execFileSync(cmd, args, { cwd: cmd === BUN && args.some((a) => a.endsWith("web-reward-run.ts")) ? path.join(ROOT, "app") : cwd, env, encoding: "utf8", timeout: 600_000, maxBuffer: 64 << 20 }).trim();
const psql = (sql: string) => sh("psql", [DB, "-Atc", sql]);
const redis = (...args: string[]) => sh("redis-cli", ["-n", REDIS_DB, ...args]);

/** Puts `usdc` test USDC on an address (real holders impersonated, never a storage write). */
export function fund(address: string, usdc: number): void {
  sh(BUN, ["run", "scripts/fork/fund.ts", "--usdc", String(usdc), address]);
}

/** The fork's chain time, seconds. */
export async function chainNow(): Promise<number> {
  const b = await rpc<{ timestamp: string }>("eth_getBlockByNumber", ["latest", false]);
  return Number(BigInt(b.timestamp));
}

/** Moves the fork clock forward and mines one block. (F28: never before a Kyber flow in the same fork.) */
export async function warp(seconds: number): Promise<void> {
  await rpc("evm_increaseTime", [seconds]);
  await rpc("evm_mine");
}

export const providerCardId = (address: string): string =>
  psql(`select c.provider_card_id from cards c join accounts a on a.id = c.account_id where a.address = decode('${address.toLowerCase().slice(2)}','hex') limit 1`);

const cardKey = (id: string) => `cards:mock:izipay:mock:fork:card:${id}`;
export function supplierCard(id: string): { last4: string; balance: string; frozen: boolean } {
  return JSON.parse(redis("get", cardKey(id)));
}
/** The mock supplier: "fail" makes its next reloads come back rejected (a frozen card at the supplier), "ok" restores. */
export function supplier(mode: "ok" | "fail", id: string): void {
  const c = supplierCard(id);
  c.frozen = mode === "fail";
  redis("set", cardKey(id), JSON.stringify(c));
}
export function setSupplierBalance(id: string, micros: bigint): void {
  const c = supplierCard(id);
  c.balance = micros.toString();
  redis("set", cardKey(id), JSON.stringify(c));
}

/** The app's own reward-run helper for this fork (scripts/fork/web-reward-run.ts); prints one JSON line. */
export function rewardRun(address: string, spendUsdc: number): { epoch: number; last: string | null } {
  // The worker's indexer marks the epoch "posted" from the EpochPosted event; the in-process runner then sets the same
  // status and is refused "posted -> posted" (finding in docs/handoffs/21b.md: app/src/modules/runner/run.ts:630 vs
  // indexer/handlers.ts:170). The exercise stops the worker for its runs; the pass pauses it (SIGSTOP by recorded PID)
  // for the run's duration and lets it catch up after.
  const pids = readFileSync(path.join(ROOT, ".fork/pids"), "utf8").split("\n").map((l) => l.trim().split(/\s+/));
  const worker = Number(pids.filter((p) => p[0] === "worker").at(-1)?.[1]);
  if (worker) process.kill(worker, "SIGSTOP");
  let out: string;
  try {
    out = sh(BUN, ["--env-file=../.fork/backend.env.fork", "run", "../scripts/fork/web-reward-run.ts", address, String(spendUsdc)], ROOT);
  } catch (e) {
    const err = e as { stderr?: Buffer | string; stdout?: Buffer | string };
    // the command line is useless in the report: keep the end of the script's own output (its error)
    throw new Error(`reward run failed: ${String(err.stderr ?? "").slice(-1200)} ${String(err.stdout ?? "").slice(-600)}`);
  } finally {
    if (worker) process.kill(worker, "SIGCONT");
  }
  return JSON.parse(out.trim().split("\n").at(-1) as string);
}

export const dbValue = psql;

/**
 * Issue fee: escrow orders come only from auto-reload, off at launch. True when the fork env turns it on
 * (AUTORELOAD_ENABLED=true in .fork/backend.env.fork); escrow and keeper cases run only then.
 */
export function autoreloadOn(): boolean {
  try {
    return /^AUTORELOAD_ENABLED=true$/m.test(readFileSync(path.join(ROOT, ".fork/backend.env.fork"), "utf8"));
  } catch {
    return false;
  }
}
