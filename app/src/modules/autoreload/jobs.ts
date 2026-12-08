import { config } from '../../config';
import type { JobModule } from '../../lib/modules';
import { autoreloadPass } from './keeper';

/** Queue `cards` (user-configured work, after `money`, KEEP-4): one keeper pass every AUTORELOAD_PASS_MS. */
const autoreloadJobs: JobModule = async (ctx) => {
  ctx.process('cards', 'autoreload:pass', () => autoreloadPass(new Date()));
  ctx.logger.info(
    { jobs: ['autoreload:pass'], queue: 'cards', enabled: config.AUTORELOAD_ENABLED },
    'autoreload: jobs registered',
  );
  await ctx.schedule('cards', 'autoreload:pass', config.AUTORELOAD_PASS_MS);
};
export default autoreloadJobs;
