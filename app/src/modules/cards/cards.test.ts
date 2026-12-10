import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import pino from 'pino';
import { setupTestDb, type TestDb } from '../../../test/db-setup';
import { call, data, signIn, testApp } from '../../api/testing';
import { cards } from '../../db/schema';
import { logger } from '../../lib/logger';
import { closeRedis, getRedis } from '../../lib/redis';
import { setEscrow } from '../reload/escrow';
import { fillerDeps, fillPass } from '../reload/filler';
import { quoteDeps } from '../reload/quote';
import { mockCode, mockControl } from './adapter';
import { PAN_SHAPED } from './domain';
import { FROZEN_MESSAGE } from './settings';
import { clearCardKeys, fakeEscrow, resetCardSettings } from './testkit';

let t: TestDb;
let f: ReturnType<typeof fakeEscrow>;
const app = testApp();
const saved = { filler: { ...fillerDeps }, sponsored: quoteDeps.sponsored };
beforeAll(async () => {
  t = await setupTestDb();
  quoteDeps.sponsored = async () => false;
});
beforeEach(async () => {
  await t.reset();
  await clearCardKeys();
  resetCardSettings();
  f = fakeEscrow();
  setEscrow(f.e);
  Object.assign(fillerDeps, { escrow: () => f.e });
});
afterAll(async () => {
  setEscrow(undefined);
  Object.assign(fillerDeps, saved.filler);
  quoteDeps.sponsored = saved.sponsored;
  await t.close();
  await closeRedis();
});

type CardView = { id: string; last4: string; status: string; cardRef: `0x${string}`; notice: string | null };

describe('cards', () => {
  test('second create returns the same card', async () => {
    const user = await signIn(t.db);
    const a = data<CardView>(await call(app, 'card.create', undefined, { cookie: user.cookie }));
    const b = data<CardView>(await call(app, 'card.create', undefined, { cookie: user.cookie }));
    expect(b).toEqual(a);
    expect(await t.db.select().from(cards)).toHaveLength(1);
    expect(a.status).toBe('issued');
    expect(a.last4).toMatch(/^\d{4}$/);
    // bound to the account on the escrow by the filler key
    expect((await f.e.cardOwner(a.cardRef)).toLowerCase()).toBe(user.address);
    const got = data<CardView>(
      await call(app, 'card.get', undefined, { type: 'query', cookie: user.cookie }),
    );
    expect(got).toEqual(a);
  });

  test('soft freeze blocks reloads', async () => {
    mockControl.freezeSupported = false;
    const user = await signIn(t.db);
    const card = data<CardView>(await call(app, 'card.create', undefined, { cookie: user.cookie }));
    const frozen = data<CardView & { soft: boolean }>(
      await call(app, 'card.freeze', undefined, { cookie: user.cookie }),
    );
    expect(frozen.soft).toBe(true);
    expect(frozen.status).toBe('frozen');
    expect(frozen.notice).toBe(FROZEN_MESSAGE);
    expect(FROZEN_MESSAGE).toBe('Reloads are paused for this card');
    // a manual top-up is paid directly from the account (issue fee step 9): card.topup refuses a frozen card
    const r = await call(
      app,
      'card.topup',
      { amount: '5000000', maxTotal: '6000000' },
      { cookie: user.cookie },
    );
    expect(r.status).toBe(409);
    expect(JSON.stringify(r.body)).toContain(FROZEN_MESSAGE);
    // an order opened anyway (e.g. before the freeze) is not filled: it refunds
    const id = f.open(user.address as `0x${string}`, card.cardRef, 5_000_000n);
    expect(await fillPass()).toEqual({ filled: 0, skipped: 1 });
    expect(f.state.fills).toEqual([]);
    expect(id).toBe(1n);
    // unfreeze needs a fresh passkey
    expect((await call(app, 'card.unfreeze', undefined, { cookie: user.cookie })).status).toBe(403);
  });

  test('no PAN stored or logged', async () => {
    const lines: string[] = [];
    // capture pino's own stream (it writes to fd 1 directly, not through process.stdout.write)
    const sym = pino.symbols.streamSym as unknown as keyof typeof logger;
    const stream = logger[sym] as unknown as { write: (s: string) => void };
    const restore = stream.write;
    const level = logger.level;
    logger.level = 'info';
    stream.write = (line: string) => {
      lines.push(line);
      restore.call(stream, line);
    };
    try {
      const user = await signIn(t.db, { fresh: true });
      const stale = await signIn(t.db);
      const card = data<CardView>(await call(app, 'card.create', undefined, { cookie: user.cookie }));
      // secrets: fresh passkey only, never cached
      expect((await call(app, 'card.secrets', undefined, { cookie: stale.cookie })).status).toBe(403);
      const s = await call(app, 'card.secrets', undefined, { cookie: user.cookie });
      expect(s.status).toBe(200);
      expect(s.headers.get('cache-control')).toBe('no-store');
      // BACKLOG 108: the card number, expiry and CVV come back (fake mock values), and must reach no log, row or key
      const d = data<{ number: string; expMonth: string; expYear: string; cvv: string }>(s);
      expect(d.number).toMatch(PAN_SHAPED);
      expect(d.cvv).toMatch(/^\d{3}$/);
      expect(d.expMonth).toMatch(/^(0[1-9]|1[0-2])$/);
      expect(d.expYear).toMatch(/^\d{4}$/);
      // codes: own card only, no-store; never logged (the dump below covers them too)
      const [row] = await t.db.select().from(cards);
      await mockCode(row?.providerCardId as string, '481516');
      const o = await call(app, 'card.otp', undefined, { cookie: user.cookie });
      expect(o.status).toBe(200);
      expect(o.headers.get('cache-control')).toBe('no-store');
      expect(data<{ codes: { code: string }[] }>(o).codes.map((c) => c.code)).toEqual(['481516']);
      // a reload end to end through the filler
      const q = await call(
        app,
        'reload.quote',
        { amount: '25000000' },
        { type: 'query', cookie: user.cookie },
      );
      expect(q.status).toBe(200);
      f.open(user.address as `0x${string}`, card.cardRef, 25_000_000n);
      expect((await fillPass()).filled).toBe(1);
    } finally {
      stream.write = restore;
      logger.level = level;
    }
    // Postgres: every row of every table
    const tables = await t.sql<
      { tablename: string }[]
    >`select tablename from pg_tables where schemaname = 'public'`;
    let dump = '';
    for (const { tablename } of tables) {
      const rows = await t.sql.unsafe(`select row_to_json(x)::text as j from "${tablename}" x`);
      dump += rows.map((r) => r.j).join('\n');
    }
    expect(dump.length).toBeGreaterThan(100);
    // Redis: every key and value this suite wrote
    const redis = getRedis();
    const keys = [...(await redis.keys('cards:*')), ...(await redis.keys('reload:*'))];
    let rdump = keys.join('\n');
    for (const k of keys) {
      const type = await redis.type(k);
      if (type === 'string') rdump += await redis.get(k);
      else if (type === 'list') rdump += (await redis.lrange(k, 0, -1)).join('\n');
      else if (type === 'set') rdump += (await redis.smembers(k)).join('\n');
    }
    // logs: drop pino's own epoch-ms "time" field, which is a 13 digit number by design
    expect(lines.join('')).toContain('reload: filled');
    const logs = lines.join('').replace(/"time":\d{13}/g, '"time":0');
    for (const [name, text] of [
      ['db', dump],
      ['redis', rdump],
      ['logs', logs],
    ] as const) {
      const hit = text.match(PAN_SHAPED);
      expect({ name, hit: hit?.[0] ?? null }).toEqual({ name, hit: null });
    }
    // the card code shown on the site never reaches a log line
    expect(logs).not.toContain('481516');
  });
});
