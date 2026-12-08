import { and, eq } from 'drizzle-orm';
import type { Hono } from 'hono';
import { db } from '../../db/client';
import { cardWebhookEvents } from '../../db/schema';
import { AppError } from '../../lib/errors';
import type { Env } from '../../lib/http';
import { parseProviderJson, sanitizeEvent, sha256, verifyWebhook } from '../cards/domain';
import { cardSettings, logProviderMode, providerScope } from '../cards/settings';

export const MAX_BODY = 64 * 1024;

/**
 * POST /v1/webhooks/izipay (ported). The raw body is read before any JSON parsing and capped at 64 KB; the HMAC is
 * checked in constant time; events dedupe on (provider_scope, provider_event_id) and a different payload for a seen
 * id is 409. Stored events are allowlisted ids only (no card numbers, CVV or OTP codes).
 */
export default function cardWebhooks(app: Hono<Env>): void {
  logProviderMode();
  app.post('/v1/webhooks/izipay', async (c) => {
    c.header('cache-control', 'no-store');
    const declared = Number(c.req.header('content-length') ?? '0');
    if (declared > MAX_BODY) throw new AppError('VALIDATION', 'Payload too large.', 413);
    const raw = Buffer.from(await c.req.arrayBuffer());
    if (raw.length > MAX_BODY) throw new AppError('VALIDATION', 'Payload too large.', 413);
    if (!verifyWebhook(cardSettings.webhookSecret, raw, c.req.header('x-izipay-signature')))
      throw new AppError('UNAUTHENTICATED', 'Invalid signature.');
    let event: ReturnType<typeof sanitizeEvent>;
    try {
      event = sanitizeEvent(parseProviderJson(raw.toString('utf8')));
    } catch {
      throw new AppError('VALIDATION', 'Invalid card event.');
    }
    const payloadHash = sha256(raw);
    const scope = providerScope();
    const [inserted] = await db
      .insert(cardWebhookEvents)
      .values({
        providerScope: scope,
        providerEventId: event.eventId,
        payloadHash,
        type: event.type,
        eventAt: event.eventAt ? new Date(event.eventAt) : null,
        payload: event.payload,
        // the sync and filler poll the supplier; a webhook is a hint, recorded for audit
        processedAt: new Date(),
      })
      .onConflictDoNothing({ target: [cardWebhookEvents.providerScope, cardWebhookEvents.providerEventId] })
      .returning({ id: cardWebhookEvents.id });
    if (!inserted) {
      const [previous] = await db
        .select({ hash: cardWebhookEvents.payloadHash })
        .from(cardWebhookEvents)
        .where(
          and(
            eq(cardWebhookEvents.providerScope, scope),
            eq(cardWebhookEvents.providerEventId, event.eventId),
          ),
        );
      if (!previous || previous.hash !== payloadHash)
        throw new AppError('CONFLICT', 'This card event ID already has a different payload.', 409);
    }
    return c.json({ received: true as const });
  });
}
