import { afterAll, beforeAll, beforeEach, expect, test } from 'bun:test';
import { setupTestDb, type TestDb } from '../../../test/db-setup';
import { testApp } from '../../api/testing';
import { cardWebhookEvents } from '../../db/schema';
import { closeRedis } from '../../lib/redis';
import { signWebhook } from '../cards/domain';
import { cardSettings } from '../cards/settings';
import { resetCardSettings } from '../cards/testkit';
import { MAX_BODY } from './routes';

let t: TestDb;
const app = testApp();
const SECRET = 'whsec_test_only';
beforeAll(async () => {
  t = await setupTestDb();
});
beforeEach(async () => {
  await t.reset();
  resetCardSettings();
  cardSettings.webhookSecret = SECRET;
});
afterAll(async () => {
  resetCardSettings();
  await t.close();
  await closeRedis();
});

const post = (body: string, signature?: string) =>
  app.request('/v1/webhooks/izipay', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-izipay-signature': signature ?? signWebhook(SECRET, body),
    },
    body,
  });

const event = (id: string, extra: Record<string, unknown> = {}) =>
  JSON.stringify({
    id,
    type: 'topup.completed',
    created: 1_800_000_000,
    data: { card_id: 'card_1', ...extra },
  });

test('bad signature 401, replay no-op, conflict 409', async () => {
  const body = event('evt_1', { topup_id: 'tp_1' });
  expect((await post(body, 'ab'.repeat(32))).status).toBe(401);
  expect((await post(body, 'not-hex')).status).toBe(401);
  expect(await t.db.select().from(cardWebhookEvents)).toHaveLength(0);

  const first = await post(body);
  expect(first.status).toBe(200);
  expect(first.headers.get('cache-control')).toBe('no-store');
  expect((await post(body)).status).toBe(200);
  const rows = await t.db.select().from(cardWebhookEvents);
  expect(rows).toHaveLength(1);
  expect(rows[0]?.providerScope).toBe('izipay:mock:default');
  expect(rows[0]?.payload).toEqual({ card_id: 'card_1', topup_id: 'tp_1' });

  // same event id, different payload
  expect((await post(event('evt_1', { topup_id: 'tp_2' }))).status).toBe(409);
  expect(await t.db.select().from(cardWebhookEvents)).toHaveLength(1);

  // 64 KB cap, checked before the signature
  const big = event('evt_2', { pad: 'x'.repeat(MAX_BODY) });
  expect((await post(big)).status).toBe(413);
  // a signed body that is not an event
  expect((await post('{"nope":1}')).status).toBe(400);
});

test('izipay delivery as documented (2026-12-09): HMAC of the raw body; X-Izipay-Timestamp is not signed', async () => {
  const body = JSON.stringify({
    id: 'evt_doc_1',
    type: 'card.issued',
    created: 1_800_000_000,
    data: { card_id: 'card_test_1', client_card_ref: 'ref_1' },
  });
  const deliver = (raw: string, signature: string, timestamp = '1800000000') =>
    app.request('/v1/webhooks/izipay', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-izipay-signature': signature,
        'x-izipay-timestamp': timestamp,
        'x-izipay-event': 'card.issued',
        'x-izipay-delivery-id': 'dlv_1',
        'x-izipay-attempt': '1',
      },
      body: raw,
    });
  const { createHmac } = await import('node:crypto');
  const good = createHmac('sha256', SECRET).update(body).digest('hex');
  expect((await deliver(body, good)).status).toBe(200);
  // a different timestamp header does not change the signature (it is not signed), so a retry still verifies
  expect((await deliver(body, good, '1800000300')).status).toBe(200);
  // one changed byte, a wrong secret or an empty signature: 401
  expect((await deliver(body.replace('ref_1', 'ref_2'), good)).status).toBe(401);
  expect((await deliver(body, createHmac('sha256', 'other').update(body).digest('hex'))).status).toBe(401);
  expect((await deliver(body, '')).status).toBe(401);
  const rows = await t.db.select().from(cardWebhookEvents);
  expect(rows).toHaveLength(1);
  expect(rows[0]?.payload).toEqual({ card_id: 'card_test_1', client_card_ref: 'ref_1' });
});
