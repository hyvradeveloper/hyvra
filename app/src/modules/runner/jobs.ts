import { like } from 'drizzle-orm';
import { config } from '../../config';
import { db } from '../../db/client';
import { kv } from '../../db/schema';
import type { JobModule } from '../../lib/modules';
import { DAY_MS, lastClosedWindow } from '../rewards/engine';
import { refreshHypePrice } from './price';
import { loadState, type RunState, runToEnd, STEPS, startRun } from './run';

/** Spec 6.2: a failing guard is retried every 15 min; the same tick also starts the daily run. */
export const TICK_EVERY_MS = 15 * 60_000;
/** Audit fix L-6: the sponsor's live HYPE price, refreshed every minute (max age 10 min). */
export const PRICE_EVERY_MS = 60_000;

/** Mutable copy for tests; production reads it once from the environment. */
export const runnerSettings = {
  enabled: config.REWARD_RUN_ENABLED,
  launch: config.LAUNCH_EPOCH_START,
};

async function openRuns(): Promise<RunState[]> {
  const rows = await db.select().from(kv).where(like(kv.key, 'runner:run:%'));
  return rows
    .map((r) => r.value as RunState)
    .filter((s) => !s.vetoed && s.done.length < STEPS.length)
    .sort((a, b) => a.epoch - b.epoch);
}

/**
 * R16: nothing is scheduled unless REWARD_RUN_ENABLED. First run 24 h after LAUNCH_EPOCH_START (the first window
 * closes then), then daily. Open runs (including an admin-started final run) are advanced in epoch order.
 */
export async function tick(now = new Date()): Promise<{ started: number | null; advanced: number[] }> {
  let started: number | null = null;
  const advanced: number[] = [];
  if (runnerSettings.enabled && runnerSettings.launch) {
    const launch = Date.parse(runnerSettings.launch);
    if (now.getTime() >= launch + DAY_MS) {
      const w = lastClosedWindow(now, runnerSettings.launch);
      if (w && !(await loadState(w.epoch))) started = (await startRun({ now })).epoch;
    }
  }
  for (const s of await openRuns()) {
    if (!runnerSettings.enabled && !s.final) continue;
    await runToEnd(s.epoch);
    advanced.push(s.epoch);
  }
  return { started, advanced };
}

const runnerJobs: JobModule = async (ctx) => {
  ctx.process('money', 'runner:tick', () => tick());
  ctx.process('money', 'runner:price', () => refreshHypePrice());
  ctx.logger.info(
    { jobs: ['runner:tick', 'runner:price'], enabled: runnerSettings.enabled },
    'runner: jobs registered',
  );
  await ctx.schedule('money', 'runner:tick', TICK_EVERY_MS);
  await ctx.schedule('money', 'runner:price', PRICE_EVERY_MS);
};
export default runnerJobs;
