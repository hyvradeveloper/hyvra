// R13, OWNER-RUN ONLY (runbook 15): one real usdSend of 1 USDC on Hyperliquid testnet to a fresh address through
// deliverEpoch, plus a forced failure (an amount above the balance) that ends in the USDC fallback. Agents never hold
// this key. Skips unless HL_TESTNET=1 and HL_TESTNET_KEYSTORE are set. The keystore password is read at a hidden
// prompt on the terminal (or from HL_TESTNET_PASSWORD when no terminal is attached).
//   HL_TESTNET=1 HL_TESTNET_KEYSTORE=<path> bun test src/modules/hyper/hyper.testnet.test.ts
// The account needs about 3 USDC on testnet: 1 sent, 1 new-account fee, margin.
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { eq } from 'drizzle-orm';
import type { Address } from 'viem';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { setupTestDb, type TestDb } from '../../../test/db-setup';
import { accounts, hlDeliveries, rewardLeaves } from '../../db/schema';
import { deliverEpoch, deliveryDeps, HL_ROUTE } from './delivery';
import {
  createHlClient,
  decryptKeystore,
  type HlClient,
  hlSettings,
  isNewHyperAccount,
  withdrawableMicros,
} from './hlClient';
import { linked } from './testkit';

const on = process.env.HL_TESTNET === '1' && !!process.env.HL_TESTNET_KEYSTORE;

function hiddenPassword(): string {
  if (process.env.HL_TESTNET_PASSWORD) return process.env.HL_TESTNET_PASSWORD;
  process.stderr.write('Rewards keystore password (hidden): ');
  const r = spawnSync(
    'sh',
    ['-c', 'stty -echo < /dev/tty; IFS= read -r p < /dev/tty; stty echo < /dev/tty; printf %s "$p"'],
    {
      stdio: ['inherit', 'pipe', 'inherit'],
    },
  );
  process.stderr.write('\n');
  return r.stdout.toString();
}

describe.skipIf(!on)('HyperCore testnet delivery (owner-run)', () => {
  let t: TestDb;
  let hl: HlClient;
  let me: Address;
  const saved = { ...deliveryDeps };
  const savedHl = { ...hlSettings };
  const fresh = privateKeyToAccount(generatePrivateKey()).address;
  const other = privateKeyToAccount(generatePrivateKey()).address;
  const E = 900_001;
  const ids = ['00000000-0000-4000-8000-00000000f001', '00000000-0000-4000-8000-00000000f002'];

  beforeAll(async () => {
    const signer = privateKeyToAccount(
      decryptKeystore(readFileSync(process.env.HL_TESTNET_KEYSTORE as string, 'utf8'), hiddenPassword()),
    );
    me = signer.address;
    hl = createHlClient({ network: 'testnet', user: me, signer });
    t = await setupTestDb();
    await t.reset();
    Object.assign(hlSettings, { enabled: true, network: 'testnet', usdDecimals: 6 });
    deliveryDeps.hl = () => hl;
    deliveryDeps.link = async (id) => linked(id === ids[0] ? fresh : other);
    deliveryDeps.floatBalance = async () => 10n ** 15n; // the real float is checked below; skip the refill path
    deliveryDeps.refill = async () => 'skipped_sufficient';
  });
  afterAll(async () => {
    Object.assign(deliveryDeps, saved);
    Object.assign(hlSettings, savedHl);
    await t?.close();
  });

  test('1 USDC to a fresh address, forced failure falls back', async () => {
    const before = await withdrawableMicros(hl, me);
    expect(before).toBeGreaterThanOrEqual(2_500_000n);
    expect(await isNewHyperAccount(hl, fresh)).toBe(true);
    for (const [i, id] of ids.entries()) {
      await t.db.insert(accounts).values({ id, address: `0x${'ab'.repeat(19)}0${i}` as `0x${string}` });
      const usd = i === 0 ? '1000000' : '1000000000000000'; // second: far above the balance -> err x3
      await t.db
        .insert(rewardLeaves)
        .values({ epoch: E, accountId: id, route: HL_ROUTE, usd, units: usd, status: 'posted' });
    }
    const r = await deliverEpoch(E);
    expect(r).toEqual({ sent: 1, fallback: 1, skipped: 0 });
    const rows = await t.db.select().from(hlDeliveries).where(eq(hlDeliveries.epoch, E));
    const ok = rows.find((x) => x.accountId === ids[0]);
    const bad = rows.find((x) => x.accountId === ids[1]);
    expect(['sent', 'confirmed']).toContain(ok?.status as string);
    expect(bad?.status).toBe('fallback');
    expect(bad?.attempts).toBe(3);
    const after = await withdrawableMicros(hl, me);
    // RESULT line for chain-facts F29/F30: signer, hash, and what the fresh destination cost the sender
    console.log(
      `RESULT hl-testnet signer=${me} hash=${ok?.hlHash} cost_micros=${before - after} (1 USDC + new-account fee) fallback_error=${bad?.lastError}`,
    );
  }, 120_000);
});
