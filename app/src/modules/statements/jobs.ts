import type { JobModule } from '../../lib/modules';
import { indexTransfers } from './transfers';

export const TRANSFERS_EVERY_MS = 5_000;

/** Todo 17: the statement transfer indexer (pay_in, pay_out, fund_in) and the fund_in source screen. */
const statementJobs: JobModule = async (ctx) => {
  ctx.process('chain', 'statements:transfers', async () => {
    // catch up in bounded passes; the next tick continues
    for (let i = 0; i < 20; i++) if (!(await indexTransfers())) break;
  });
  ctx.logger.info({ jobs: ['statements:transfers'] }, 'statements registered');
  await ctx.schedule('chain', 'statements:transfers', TRANSFERS_EVERY_MS);
};
export default statementJobs;
