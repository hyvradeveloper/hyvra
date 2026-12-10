import type { Hono } from 'hono';
import { mountTrpc } from '../api/root';
import accountJobs from '../modules/accounts/jobs';
// Todo 12: auto-reload keeper.
import autoreloadJobs from '../modules/autoreload/jobs';
import cardWebhooks from '../modules/card-webhooks/routes';
import cardJobs, { cardPayJobs } from '../modules/cards/jobs';
import health from '../modules/health/routes';
// todo 15
import hyperJobs from '../modules/hyper/jobs';
import indexerJobs from '../modules/indexer/jobs';
import moneyJobs from '../modules/reload/jobs';
import riskJobs from '../modules/risk/jobs';
import runnerJobs from '../modules/runner/jobs';
// todo 14
import epochFileRoutes from '../modules/runner/router';
import statementJobs from '../modules/statements/jobs';
// todo 17
import statementCsvRoute from '../modules/statements/router';
import type { Env } from './http';
import type { WorkerCtx } from './queue';

// Static import list (no filesystem globbing, so `bun build` works).
// App procedures are tRPC (src/api/root.ts, mounted at /trpc); plain Hono routes are for health and webhooks.
export type RouteModule = (app: Hono<Env>) => void;
export type JobModule = (ctx: WorkerCtx) => void | Promise<void>;

export const routeModules: readonly RouteModule[] = [
  health,
  cardWebhooks,
  epochFileRoutes,
  // todo 17: GET /statements.csv
  statementCsvRoute,
  mountTrpc,
] as const;

/** Every worker job by name. WORKER_JOBS picks a subset; an unknown name refuses to start (R16). */
/** Order matters: `money` (refunds, fills) registers before `cards` (KEEP-4). */
export const JOBS = {
  money: moneyJobs,
  accounts: accountJobs,
  indexer: indexerJobs,
  // issue fee: cards:pay rides with the cards job (one WORKER_JOBS name), registered after sync and bind
  cards: async (ctx) => {
    await cardJobs(ctx);
    await cardPayJobs(ctx);
  },
  // Todo 12: after money (KEEP-4).
  autoreload: autoreloadJobs,
  // todo 14
  runner: runnerJobs,
  // todo 15: after runner (it delivers what the runner hands off)
  hyper: hyperJobs,
  // todo 16
  risk: riskJobs,
  // todo 17: statement transfers (pay_in, pay_out, fund_in) and the fund_in screen
  statements: statementJobs,
} as const satisfies Record<string, JobModule>;
export type JobName = keyof typeof JOBS;
export const JOB_NAMES = Object.keys(JOBS) as JobName[];

export function selectJobs(names: readonly string[]): { name: JobName; register: JobModule }[] {
  const unknown = names.filter((n) => !(n in JOBS));
  if (unknown.length > 0) throw new Error(`WORKER_JOBS has unknown job names: ${unknown.join(', ')}`);
  const picked = names.length === 0 ? JOB_NAMES : (names as JobName[]);
  return [...new Set(picked)].map((name) => ({ name, register: JOBS[name] }));
}
