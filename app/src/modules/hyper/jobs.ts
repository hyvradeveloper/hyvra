import type { JobModule } from '../../lib/modules';
import { deliverEpoch, openEpochs } from './delivery';
import { hlSettings, loadRewardsSigner } from './hlClient';

/** Safety table: a failed float read retries every 5 min. */
export const DELIVER_EVERY_MS = 5 * 60_000;

/** Every epoch with work left, oldest first. */
export async function deliverOpen(): Promise<number[]> {
  const done: number[] = [];
  for (const e of await openEpochs()) {
    await deliverEpoch(e);
    done.push(e);
  }
  return done;
}

/**
 * R12: with the route on, the delivery job refuses to start unless the rewards key loads from HL_REWARDS_KEYSTORE
 * (password from /etc/hyvra/worker-keystore.env, root 0600, read by the worker unit only). With the route off it still runs: pending rows fall back to USDC.
 */
const hyperJobs: JobModule = async (ctx) => {
  if (hlSettings.enabled) loadRewardsSigner();
  // 14's hand-off step enqueues `hypercore:deliver` { epoch } on the money queue
  ctx.process('money', 'hypercore:deliver', (job) =>
    deliverEpoch(Number((job.data as { epoch: number }).epoch)),
  );
  ctx.process('money', 'hyper:deliver', () => deliverOpen());
  ctx.logger.info(
    { jobs: ['hypercore:deliver', 'hyper:deliver'], enabled: hlSettings.enabled },
    'hyper:deliver registered',
  );
  await ctx.schedule('money', 'hyper:deliver', DELIVER_EVERY_MS);
};
export default hyperJobs;
