import type { JobModule } from '../../lib/modules';
import { CARD_PAY_EVERY_MS, payPass } from './pay';
import { syncPass } from './reconcile';
import { bindPass } from './service';
import { logProviderMode } from './settings';

export const CARD_SYNC_EVERY_MS = 60_000;
export const CARD_BIND_EVERY_MS = 15_000;

/** Queue `cards`: user-triggered supplier work, separate from the money queue (KEEP-4). */
const cardJobs: JobModule = async (ctx) => {
  logProviderMode();
  ctx.process('cards', 'cards:sync', () => syncPass());
  ctx.process('cards', 'cards:bind', () => bindPass());
  ctx.logger.info({ jobs: ['cards:sync', 'cards:bind'], queue: 'cards' }, 'cards: jobs registered');
  await ctx.schedule('cards', 'cards:bind', CARD_BIND_EVERY_MS);
  await ctx.schedule('cards', 'cards:sync', CARD_SYNC_EVERY_MS);
};
export default cardJobs;

/**
 * Issue fee design 3 step 7: job cards:pay (every 10 s) settles direct card payments. Registered with the `cards` job
 * in lib/modules.ts, so any worker that runs `cards` (the default runs every job) follows card payments too.
 */
export const cardPayJobs: JobModule = async (ctx) => {
  ctx.process('cards', 'cards:pay', () => payPass());
  ctx.logger.info({ jobs: ['cards:pay'], queue: 'cards' }, 'cards: pay job registered');
  await ctx.schedule('cards', 'cards:pay', CARD_PAY_EVERY_MS);
};
