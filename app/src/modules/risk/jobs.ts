import { sendAlert } from '../../lib/alerts';
import type { JobModule } from '../../lib/modules';
import { geofenceDaysLeft, geofenceState, geoipSettings, geoSettings } from './geofence';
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

export const GEOIP_CHECK_EVERY_MS = 6 * 3_600_000;

/**
 * F12 follow-up: the pinned country database ages out (GEOIP_MAX_AGE_DAYS) and then, fail closed, every card order is
 * refused. Warn from GEOIP_WARN_DAYS before that, and alert critical while the geofence is off.
 */
export async function geoipPass(
  alert: (
    key: string,
    level: 'warning' | 'critical',
    message: string,
    details?: Record<string, unknown>,
  ) => Promise<unknown> = sendAlert,
): Promise<{ on: boolean; daysLeft: number | null }> {
  const state = geofenceState();
  const daysLeft = geofenceDaysLeft();
  const fix =
    'bump GEOIP_URL/GEOIP_SHA256 in provision.sh to the current month, then run provision.sh --geoip';
  if (!state.on) {
    const effect = geoSettings.cardFailClosed
      ? 'every card order is refused (country_unknown)'
      : 'card orders are not country checked';
    await alert('risk:geoip-off', 'critical', `country database is ${state.reason}: ${effect}; ${fix}`, {
      reason: state.reason,
      builtAt: state.builtAt ?? null,
    });
  } else if (daysLeft !== null && daysLeft <= geoipSettings.warnDays) {
    await alert('risk:geoip-aging', 'warning', `country database goes stale in ${daysLeft} days; ${fix}`, {
      builtAt: state.builtAt,
      daysLeft,
    });
  }
  return { on: state.on, daysLeft };
}

/** Boot refuses (throws) when there is neither a stored list nor a committed snapshot (R2). */
const riskJobs: JobModule = async (ctx) => {
  await ensureSanctionsLoaded();
  ctx.process('money', 'risk:sanctions', () => sanctionsPass());
  ctx.process('money', 'risk:geoip', () => geoipPass());
  ctx.logger.info({ jobs: ['risk:sanctions', 'risk:geoip'] }, 'risk registered');
  await ctx.schedule('money', 'risk:sanctions', SANCTIONS_EVERY_MS);
  await ctx.schedule('money', 'risk:geoip', GEOIP_CHECK_EVERY_MS);
};
export default riskJobs;
