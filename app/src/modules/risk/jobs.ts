import { sendAlert } from '../../lib/alerts';
import type { JobModule } from '../../lib/modules';
import { ensureSanctionsLoaded, refreshSanctions, sanctionsAgeHours } from './sanctions';

export const SANCTIONS_EVERY_MS = 24 * 3_600_000;
export const SANCTIONS_STALE_HOURS = 72;

/** Refresh the SDN set; on failure the previous snapshot stays and an alert fires once the list is over 72 h old. */
export async function sanctionsPass(): Promise<{ ok: boolean }> {
  let ok = true;
  try {
    await refreshSanctions();
  } catch {
    ok = false; // refreshSanctions already warned
  }
  const age = await sanctionsAgeHours();
  if ((age === null && !ok) || (age !== null && age > SANCTIONS_STALE_HOURS))
    await sendAlert(
      'risk:sanctions-stale',
      'critical',
      `sanctions list is stale (${age === null ? 'never refreshed' : `${Math.round(age)} h old`})`,
      { hours: age },
    );
  return { ok };
}

/** Boot refuses (throws) when there is neither a stored list nor a committed snapshot (R2). */
const riskJobs: JobModule = async (ctx) => {
  await ensureSanctionsLoaded();
  ctx.process('money', 'risk:sanctions', () => sanctionsPass());
  ctx.logger.info({ jobs: ['risk:sanctions'] }, 'risk registered');
  await ctx.schedule('money', 'risk:sanctions', SANCTIONS_EVERY_MS);
};
export default riskJobs;
