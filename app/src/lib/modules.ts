import type { Hono } from 'hono';
import { mountTrpc } from '../api/root';
import accountJobs from '../modules/accounts/jobs';
import health from '../modules/health/routes';
import indexerJobs from '../modules/indexer/jobs';
import type { Env } from './http';
import type { WorkerCtx } from './queue';

// Static import list (no filesystem globbing, so `bun build` works).
// App procedures are tRPC (src/api/root.ts, mounted at /trpc); plain Hono routes are for health and webhooks.
export type RouteModule = (app: Hono<Env>) => void;
export type JobModule = (ctx: WorkerCtx) => void | Promise<void>;

export const routeModules: readonly RouteModule[] = [health, mountTrpc] as const;

/** Every worker job by name. WORKER_JOBS picks a subset; an unknown name refuses to start (R16). */
export const JOBS = { accounts: accountJobs, indexer: indexerJobs } as const satisfies Record<
  string,
  JobModule
>;
export type JobName = keyof typeof JOBS;
export const JOB_NAMES = Object.keys(JOBS) as JobName[];

export function selectJobs(names: readonly string[]): { name: JobName; register: JobModule }[] {
  const unknown = names.filter((n) => !(n in JOBS));
  if (unknown.length > 0) throw new Error(`WORKER_JOBS has unknown job names: ${unknown.join(', ')}`);
  const picked = names.length === 0 ? JOB_NAMES : (names as JobName[]);
  return [...new Set(picked)].map((name) => ({ name, register: JOBS[name] }));
}
