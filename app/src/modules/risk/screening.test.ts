import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { eq } from 'drizzle-orm';
import { setupTestDb, type TestDb } from '../../../test/db-setup';
import { accounts, riskEvents } from '../../db/schema';
import { closeRedis } from '../../lib/redis';
import { HYPER_ADDRESS_SCREENED, linkChallenge } from '../hyper/link';
import { allowFundingSource, allowHyperDestination, allowHyperSend, allowReload } from './index';
import { ensureSanctionsLoaded, snapshotDeps } from './sanctions';
import { screeningDeps } from './screening';
import { makeAccount } from './testkit';

let t: TestDb;
const savedExploit = new Set(screeningDeps.exploit);
beforeAll(async () => {
  t = await setupTestDb();
});
beforeEach(async () => {
  await t.reset();
  screeningDeps.exploit = new Set(savedExploit);
});
afterAll(async () => {
  screeningDeps.exploit = savedExploit;
  await t.close();
  await closeRedis();
});

const SDN = snapshotDeps.snapshot().addresses[0] as string as `0x${string}`;

describe('screening', () => {
  test('exploit address blocked', async () => {
    const bad = '0x00000000000000000000000000000000deadbeef' as const;
    expect(screeningDeps.exploit.has(bad)).toBe(false); // the committed list starts empty
    expect(await allowHyperDestination(bad)).toEqual({ ok: true });
    screeningDeps.exploit.add(bad);
    expect(await allowHyperDestination(bad)).toEqual({ ok: false, reason: 'exploit' });
    expect(await allowFundingSource('0x00000000000000000000000000000000DEADBEEF')).toEqual({
      ok: false,
      reason: 'exploit',
    });
    expect(await allowHyperDestination('0x00000000000000000000000000000000000000a1')).toEqual({ ok: true });
  });

  test('hit freezes and logs', async () => {
    await ensureSanctionsLoaded();
    expect(SDN).toMatch(/^0x[0-9a-f]{40}$/);
    // reload open: the opener's own address on the list
    const a = await makeAccount(t.db, 1);
    expect(await allowReload(a.id, 10_000_000n)).toEqual({ ok: true });
    await t.db.update(accounts).set({ address: SDN }).where(eq(accounts.id, a.id));
    expect(await allowReload(a.id, 10_000_000n)).toEqual({ ok: false, reason: 'sanctioned' });
    expect((await t.db.select().from(accounts).where(eq(accounts.id, a.id)))[0]?.frozen).toBe(true);
    // afterwards the account is simply frozen
    expect(await allowReload(a.id, 10_000_000n)).toEqual({ ok: false, reason: 'frozen' });
    // an inflow source on the list
    const b = await makeAccount(t.db, 2);
    const { riskDeps } = await import('./index');
    const saved = riskDeps.inflowSources;
    riskDeps.inflowSources = async () => [SDN];
    try {
      expect(await allowReload(b.id, 10_000_000n)).toEqual({ ok: false, reason: 'sanctioned' });
    } finally {
      riskDeps.inflowSources = saved;
    }
    // a HyperCore destination and a fund-route source, each tied to an account
    const c = await makeAccount(t.db, 3);
    expect(await allowHyperDestination(SDN, c.id)).toEqual({ ok: false, reason: 'sanctioned' });
    const d = await makeAccount(t.db, 4);
    expect(await allowFundingSource(SDN, d.id)).toEqual({ ok: false, reason: 'sanctioned' });
    const events = await t.db.select().from(riskEvents).where(eq(riskEvents.kind, 'screening_hit'));
    expect(events).toHaveLength(4);
    expect(events.every((e) => e.action === 'blocked')).toBe(true);
    expect(events.map((e) => e.accountId).sort()).toEqual([a.id, b.id, c.id, d.id].sort());
    for (const id of [b.id, c.id, d.id])
      expect((await t.db.select().from(accounts).where(eq(accounts.id, id)))[0]?.frozen).toBe(true);
  });

  test('BACKLOG 49: an unreadable inflow screen refuses reload open (retryable, logged), recovery allows', async () => {
    const a = await makeAccount(t.db, 5);
    const { riskDeps } = await import('./index');
    const saved = riskDeps.inflowSources;
    riskDeps.inflowSources = async () => {
      throw new Error('connection terminated');
    };
    try {
      expect(await allowReload(a.id, 10_000_000n)).toEqual({ ok: false, reason: 'screening_unavailable' });
      expect(await allowReload(a.id, 10_000_000n)).toEqual({ ok: false, reason: 'screening_unavailable' });
    } finally {
      riskDeps.inflowSources = saved;
    }
    const events = await t.db.select().from(riskEvents).where(eq(riskEvents.kind, 'screening_unavailable'));
    expect(events).toHaveLength(2);
    expect(events.every((e) => e.accountId === a.id && e.action === 'blocked')).toBe(true);
    expect(events[0]?.detail).toMatchObject({ for: 'reload', check: 'inflow' });
    // retryable: nothing is frozen, and once the read works again the same reload is allowed
    expect((await t.db.select().from(accounts).where(eq(accounts.id, a.id)))[0]?.frozen).toBe(false);
    expect(await allowReload(a.id, 10_000_000n)).toEqual({ ok: true });
  });

  test('BACKLOG 60: hyper link refuses a listed HyperCore address with the delivery screen; the send screen stays', async () => {
    await ensureSanctionsLoaded();
    const a = await makeAccount(t.db, 60);
    let err: { code?: string; details?: unknown } | null = null;
    try {
      await linkChallenge(a.id, SDN);
    } catch (e) {
      err = e as typeof err;
    }
    expect(err).toMatchObject({ code: 'FORBIDDEN', details: { reason: HYPER_ADDRESS_SCREENED } });
    // same record and freeze as a send-time hit
    const [row] = await t.db.select().from(accounts).where(eq(accounts.id, a.id));
    expect(row?.frozen).toBe(true);
    const ev = await t.db.select().from(riskEvents).where(eq(riskEvents.accountId, a.id));
    expect(ev.some((e) => e.kind === 'screening_hit')).toBe(true);
    // the per-send screen is unchanged: a listed destination is still refused at delivery
    const b = await makeAccount(t.db, 61);
    expect(await allowHyperSend(b.id, SDN)).toEqual({ ok: false, reason: 'sanctioned' });
  });
});
