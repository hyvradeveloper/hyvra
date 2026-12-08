import type { JobModule } from '../../lib/modules';
import { fillPass } from './filler';
import { refundPass } from './refunder';

/** R7: every due order is refunded within 60 s. */
export const REFUND_EVERY_MS = 30_000;
/** The filler's escrow scan cadence (2 s). */
export const FILL_EVERY_MS = 2_000;

/** Queue `money`: refunds first, then fills; registered before the `cards` queue (KEEP-4, R18). */
const moneyJobs: JobModule = async (ctx) => {
  ctx.process('money', 'reload:refund', () => refundPass(new Date()));
  ctx.process('money', 'reload:fill', () => fillPass());
  ctx.logger.info({ jobs: ['reload:refund', 'reload:fill'], queue: 'money' }, 'money: jobs registered');
  await ctx.schedule('money', 'reload:refund', REFUND_EVERY_MS);
  await ctx.schedule('money', 'reload:fill', FILL_EVERY_MS);
};
export default moneyJobs;
