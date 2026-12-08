import type { JobModule } from '../../lib/modules';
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
