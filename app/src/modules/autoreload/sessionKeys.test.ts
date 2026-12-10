import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import pino from 'pino';
import { setupTestDb, type TestDb } from '../../../test/db-setup';
import { call, signIn, testApp } from '../../api/testing';
import { autoreloadRules } from '../../db/schema';
import { logger } from '../../lib/logger';
import { closeRedis } from '../../lib/redis';
import { fakeEscrow, seedCard } from '../cards/testkit';
import { setEscrow } from '../reload/escrow';
import { installDeps } from './install';
import { autoreloadPass, keeperDeps } from './keeper';
import { prepared, stubInstallDeps } from './router.test';
import { encryptSessionKey, loadSessionKey, newSessionKey } from './sessionKeys';
import './testkit';

let t: TestDb;
const app = testApp();
const saved = { install: { ...installDeps }, keeper: { ...keeperDeps } };
beforeAll(async () => {
  t = await setupTestDb();
  await t.reset();
});
afterAll(async () => {
  Object.assign(installDeps, saved.install);
  Object.assign(keeperDeps, saved.keeper);
  setEscrow(undefined);
  await t.close();
  await closeRedis();
});

describe('session keys', () => {
  test('AAD mismatch fails, plaintext absent from logs and responses', async () => {
    const a = crypto.randomUUID();
    const b = crypto.randomUUID();
    const k = await newSessionKey(a);
    expect(loadSessionKey({ accountId: a, sessionKeyEnc: k.enc, sessionKeyAddress: k.address }).address).toBe(
      k.address,
    );
    // another account's AAD, a flipped byte, or a swapped address all fail
    expect(() =>
      loadSessionKey({ accountId: b, sessionKeyEnc: k.enc, sessionKeyAddress: k.address }),
    ).toThrow();
    const raw = Buffer.from(k.enc.slice(3), 'base64');
    raw[40] = (raw[40] as number) ^ 1;
    expect(() =>
      loadSessionKey({
        accountId: a,
        sessionKeyEnc: `v1.${raw.toString('base64')}`,
        sessionKeyAddress: k.address,
      }),
    ).toThrow();
    const other = await newSessionKey(a);
    expect(() =>
      loadSessionKey({ accountId: a, sessionKeyEnc: k.enc, sessionKeyAddress: other.address }),
    ).toThrow();
    expect(encryptSessionKey(a, `0x${'22'.repeat(32)}`)).not.toBe(
      encryptSessionKey(a, `0x${'22'.repeat(32)}`),
    );

    // end to end: set through the API, one keeper pass that signs with the key; capture every log line
    const lines: string[] = [];
    const bodies: string[] = [];
    const sym = pino.symbols.streamSym as unknown as keyof typeof logger;
    const stream = logger[sym] as unknown as { write: (s: string) => void };
    const restore = stream.write;
    const level = logger.level;
    logger.level = 'trace';
    stream.write = (line: string) => {
      lines.push(line);
    };
    let pk = '';
    try {
      stubInstallDeps();
      const f = fakeEscrow();
      setEscrow(f.e);
      const user = await signIn(t.db, { fresh: true });
      const { card } = await seedCard(t.db, { accountId: user.accountId as string });
      const set = await call(
        app,
        'autoreload.set',
        {
          cardId: card.id,
          floor: '20000000',
          target: '100000000',
          dailyCap: '200000000',
          maxPerReload: '50000000',
        },
        { cookie: user.cookie },
      );
      bodies.push(JSON.stringify(set.body));
      expect(prepared.length).toBeGreaterThan(0);
      const [rule] = await t.db.select().from(autoreloadRules);
      if (!rule) throw new Error('no rule');
      // the test reads the key only to search for it
      pk = decryptForTest(rule);
      expect(loadSessionKey(rule).address.toLowerCase()).toBe(rule.sessionKeyAddress);
      Object.assign(keeperDeps, {
        enabled: () => true, // auto-reload is off by default since the issue fee change
        escrow: () => f.e,
        installed: async () => true,
        balance: async () => ({ balanceMicros: 0n, at: new Date() }),
        spentOnDay: async () => 0n,
        usdcState: async () => ({ balance: 10n ** 12n, allowance: 10n ** 12n }),
        receipt: async () => null,
        send: async (i: { key: { sign: (x: { hash: `0x${string}` }) => Promise<string> } }) => {
          await i.key.sign({ hash: `0x${'01'.repeat(32)}` });
          logger.info({ input: i }, 'test: send input');
          return { status: 'sent' as const, opHash: `0x${'cd'.repeat(32)}` as `0x${string}`, prepId: 'x' };
        },
      });
      expect((await autoreloadPass(new Date())).sent).toBe(1);
      const got = await call(app, 'autoreload.get', undefined, { type: 'query', cookie: user.cookie });
      bodies.push(JSON.stringify(got.body));
    } finally {
      stream.write = restore;
      logger.level = level;
    }
    expect(pk).toMatch(/^[0-9a-f]{64}$/);
    expect(lines.length).toBeGreaterThan(0);
    for (const text of [...lines, ...bodies]) expect(text.toLowerCase()).not.toContain(pk);
    // Postgres: only the ciphertext
    const dump = JSON.stringify(await t.db.select().from(autoreloadRules));
    expect(dump.toLowerCase()).not.toContain(pk);
  });
});

/** Decrypts the stored key the way loadSessionKey does, returning bare hex (test only). */
function decryptForTest(rule: typeof autoreloadRules.$inferSelect): string {
  const { createDecipheriv } = require('node:crypto') as typeof import('node:crypto');
  const buf = Buffer.from((rule.sessionKeyEnc as string).slice(3), 'base64');
  const d = createDecipheriv('aes-256-gcm', Buffer.from('11'.repeat(32), 'hex'), buf.subarray(0, 12), {
    authTagLength: 16,
  });
  d.setAAD(Buffer.from(`hyvra:autoreload:${rule.accountId}`));
  d.setAuthTag(buf.subarray(12, 28));
  return Buffer.concat([d.update(buf.subarray(28)), d.final()]).toString('hex');
}
