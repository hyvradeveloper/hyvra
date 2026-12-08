import { db } from '../../db/client';
import { notifications } from '../../db/schema';
import { logger } from '../../lib/logger';
import { hit } from '../../lib/ratelimit';
import { getRedis } from '../../lib/redis';
import { sendTelegram } from './telegram';

export const notifySettings = {
  /** R14: at most this many ops messages per minute, and the same key at most once per dedupe window. */
  perMinute: 20,
  dedupeSec: 600,
};

/** A notice the person sees in the app. `body` holds no secrets. */
export async function notifyUser(
  accountId: string,
  kind: string,
  body: Record<string, unknown> = {},
): Promise<void> {
  await db.insert(notifications).values({ accountId, kind, body });
}

export type OpsResult = 'sent' | 'deduped' | 'rate_limited' | 'failed';

/** R14: an ops alert to the team Telegram chat. Dedupe by key (10 min), then the 20/min limit; never throws. */
export async function notifyOps(key: string, text: string): Promise<OpsResult> {
  try {
    const first = await getRedis().set(`notify:dedupe:${key}`, '1', 'EX', notifySettings.dedupeSec, 'NX');
    if (first !== 'OK') return 'deduped';
    const { count } = await hit('notify:ops', 60);
    if (count > notifySettings.perMinute) return 'rate_limited';
    return (await sendTelegram(text)) ? 'sent' : 'failed';
  } catch (err) {
    logger.error({ err: String(err), key }, 'ops notification failed');
    return 'failed';
  }
}
