import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { readdirSync, readFileSync } from 'node:fs';
import { eq } from 'drizzle-orm';
import { setupTestDb, type TestDb } from '../../../test/db-setup';
import { accounts, auditLog } from '../../db/schema';
import { closeRedis } from '../../lib/redis';
import { keeperDeps } from '../autoreload/keeper';
import { clearCardKeys, fakeEscrow } from '../cards/testkit';
import { deliveryDeps } from '../hyper/delivery';
import { fillerDeps } from '../reload/filler';
import { refunderDeps, refundPass } from '../reload/refunder';
import { allowAutoReload, allowFill, allowHyperSend, allowReload } from './index';
import { snapshotDeps } from './sanctions';
import { pauseCardOrders, switchProgram } from './state';
import { makeAccount } from './testkit';

let t: TestDb;
const savedRefunder = { ...refunderDeps };
beforeAll(async () => {
  t = await setupTestDb();
});
beforeEach(async () => {
  await t.reset();
  await clearCardKeys();
});
afterAll(async () => {
  Object.assign(refunderDeps, savedRefunder);
  await t.close();
  await closeRedis();
});

const here = new URL('.', import.meta.url).pathname;

describe('risk', () => {
  test('frozen account exits still work', async () => {
    const a = await makeAccount(t.db, 1, { frozen: true });
    // entries are gated ...
    expect(await allowReload(a.id, 1_000_000n)).toEqual({ ok: false, reason: 'frozen' });
    expect(await allowAutoReload(a.id)).toEqual({ ok: false, reason: 'frozen' });
    expect(await allowHyperSend(a.id, '0x00000000000000000000000000000000000000a1')).toEqual({
      ok: false,
      reason: 'frozen',
    });
    expect(await keeperDeps.risk(a.id)).toMatchObject({ ok: false });
    expect(await fillerDeps.allowReload(a.id, 1n)).toBe(false);
    expect(await deliveryDeps.allowDestination('0x00000000000000000000000000000000000000a1', a.id)).toBe(
      false,
    );
    // ... exits are not: an open escrow order of the frozen account still refunds when due
    const f = fakeEscrow();
    refunderDeps.escrow = () => f.e;
    const id = f.open(a.address as `0x${string}`, `0x${'22'.repeat(32)}`, 10_000_000n);
    f.state.now += 1_000n;
    expect((await refundPass(new Date())).refunded).toBe(1);
    expect(f.state.refunds).toEqual([id]);
    // and the refund and claim code never consults the risk module or the frozen flag
    for (const file of ['reload/refunder.ts', 'runner/claims.ts', 'rewards/router.ts'])
      expect([file, /risk|frozen/i.test(readFileSync(`${here}../${file}`, 'utf8'))]).toEqual([file, false]);
    // an unfrozen account passes the same gates
    const ok = await makeAccount(t.db, 2);
    expect(await allowReload(ok.id, 1_000_000n)).toEqual({ ok: true });
    expect(await allowFill(ok.id)).toBe(true);
    expect(await keeperDeps.risk(ok.id)).toEqual({ ok: true });
    expect(await allowHyperSend(ok.id, '0x00000000000000000000000000000000000000a1')).toEqual({ ok: true });
    expect((await t.db.select().from(accounts).where(eq(accounts.id, ok.id)))[0]?.frozen).toBe(false);
  });

  test('card orders paused keeps reloads; a paused program stops them', async () => {
    const a = await makeAccount(t.db, 3);
    await pauseCardOrders('0xadmin', 'BIN problem');
    expect(await allowReload(a.id, 1_000_000n)).toEqual({ ok: true });
    await t.db.update((await import('../../db/schema')).programState).set({ active: 'paused' });
    expect(await allowReload(a.id, 1_000_000n)).toEqual({ ok: false, reason: 'program_paused' });
    expect(await allowFill(a.id)).toBe(false);
    await switchProgram('0xadmin', 'backup');
    expect((await t.db.select().from(auditLog)).map((r) => r.action)).toEqual([
      'risk.pause_card_orders',
      'risk.switch_program',
    ]);
  });

  test('no on-chain pause call in risk module', () => {
    const files = readdirSync(here).filter(
      (f) => f.endsWith('.ts') && !f.endsWith('.test.ts') && f !== 'testkit.ts',
    );
    expect(files.length).toBeGreaterThan(5);
    for (const f of files) {
      const src = readFileSync(`${here}${f}`, 'utf8');
      expect([
        f,
        /lib\/keeper|writeContract|sendTransaction|sendRawTransaction|walletClient|privateKeyToAccount|simulateContract/.test(
          src,
        ),
      ]).toEqual([f, false]);
      expect([f, /functionName:\s*['"][a-z]*[pP]ause/.test(src)]).toEqual([f, false]);
      expect([f, /from\s+['"]\.\.\/(reload\/escrow|accounts\/service|runner\/)/.test(src)]).toEqual([
        f,
        false,
      ]);
    }
    expect(snapshotDeps.snapshot().addresses.length).toBeGreaterThan(0);
  });
});
