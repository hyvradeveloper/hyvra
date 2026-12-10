import { afterAll, beforeAll, beforeEach, expect, test } from 'bun:test';
import { setupTestDb, type TestDb } from '../../../test/db-setup';
import { reloadOrders } from '../../db/schema';
import type { AppError } from '../../lib/errors';
import { closeRedis } from '../../lib/redis';
import { seedRefund } from '../accounts/testkit';
import { cardSettings } from '../cards/settings';
import { clearCardKeys, fakeEscrow, resetCardSettings, seedCard } from '../cards/testkit';
import { setEscrow } from './escrow';
import { planDeps } from './plan';
import { feeOf, quoteDeps, quoteReload } from './quote';

let t: TestDb;
let f: ReturnType<typeof fakeEscrow>;
const savedSponsored = quoteDeps.sponsored;
beforeAll(async () => {
  t = await setupTestDb();
  quoteDeps.sponsored = async () => true;
});
beforeEach(async () => {
  await t.reset();
  await clearCardKeys();
  f = fakeEscrow();
  setEscrow(f.e);
});
afterAll(async () => {
  setEscrow(undefined);
  quoteDeps.sponsored = savedSponsored;
  await t.close();
  await closeRedis();
});

const refusal = async (p: Promise<unknown>) => {
  try {
    await p;
  } catch (err) {
    return err as AppError;
  }
  throw new Error('expected a refusal');
};

test('caps read from contract and enforced', async () => {
  const { accountId, address } = await seedCard(t.db);
  // values no config holds: the quote can only know them from the escrow's getters
  f.state.feeBps = 37;
  f.state.limits = {
    minReload: 2_000_000n,
    maxPerReload: 100_000_000n,
    maxPerAccountDay: 150_000_000n,
    maxGlobalDay: 400_000_000n,
  };
  f.state.usedAccount.set(address.toLowerCase(), 120_000_000n);
  f.state.usedGlobal = 390_000_000n;

  const q = await quoteReload(accountId, 5_000_000n);
  expect(q.feeMicros).toBe(feeOf(5_000_000n, 37));
  expect(q.feeMicros).toBe(18_500n);
  expect(q.totalMicros).toBe(5_018_500n);
  expect(q.capLeftAccountDay).toBe(30_000_000n);
  expect(q.capLeftGlobalDay).toBe(10_000_000n);
  expect(q.deadlineSec).toBe(900);

  const min = await refusal(quoteReload(accountId, 1_999_999n));
  expect(min.message).toContain('2 USDC');
  const per = await refusal(quoteReload(accountId, 100_000_001n));
  expect(per.message).toContain('100 USDC');
  const acct = await refusal(quoteReload(accountId, 30_000_001n));
  expect(acct.message).toContain('30 USDC more today');
  expect((acct.details as { capLeftAccountDay: string }).capLeftAccountDay).toBe('30000000');
  const global = await refusal(quoteReload(accountId, 10_000_001n));
  expect(global.code).toBe('NO_CAPACITY');
  expect((global.details as { capLeftGlobalDay: string }).capLeftGlobalDay).toBe('10000000');

  // the contract moves (another reload lands): the next quote follows it
  f.state.usedGlobal = 400_000_000n;
  expect((await refusal(quoteReload(accountId, 2_000_000n))).code).toBe('NO_CAPACITY');
});

test('a fee that differs from the rule is refused', async () => {
  const { accountId } = await seedCard(t.db);
  f.e.quote = async (amount) => ({ fee: 1n, total: amount + 1n });
  expect((await refusal(quoteReload(accountId, 5_000_000n))).code).toBe('UPSTREAM_UNAVAILABLE');
});

test('BACKLOG 61: the quote says unsponsored when the build would hit the reload gate (open order or cooldown)', async () => {
  const { accountId } = await seedCard(t.db);
  const savedGas = quoteDeps.gasPrice;
  quoteDeps.gasPrice = async () => 1_000_000_000n;
  try {
    // the real check: no order yet, the gas pre-check passes
    expect(await savedSponsored(accountId, new Date())).toBe(true);
    await t.db.insert(reloadOrders).values({
      id: 6101n,
      accountId,
      amount: '10000000',
      fee: '50000',
      status: 'open',
      deadline: new Date(Date.now() + 600_000),
    });
    expect(await savedSponsored(accountId, new Date())).toBe(false);
    await seedRefund(t.db, 6101n, new Date());
    expect(await savedSponsored(accountId, new Date())).toBe(false);
    // the cooldown passes: sponsored again
    expect(await savedSponsored(accountId, new Date(Date.now() + 2 * 3600_000))).toBe(true);
  } finally {
    quoteDeps.gasPrice = savedGas;
  }
});

test('BACKLOG 108: the quote carries izipay 3% + network fee and the amount on card (sandbox: 20 -> 19.30 on polygon)', async () => {
  const { accountId } = await seedCard(t.db);
  f.state.feeBps = 150;
  // the sandbox run's settings (3%, polygon); live defaults are 2.5% and trc20 (BACKLOG 111)
  Object.assign(cardSettings, { topupFeeBps: 300, topupNetwork: 'polygon' });
  const q = await quoteReload(accountId, 20_000_000n);
  expect(q.feeMicros).toBe(300_000n); // Hyvra 1.5%
  expect(q.totalMicros).toBe(20_300_000n);
  expect(q.supplier).toEqual({
    feeBps: 300,
    feeMicros: 600_000n,
    networkFeeMicros: 100_000n,
    onCardMicros: 19_300_000n,
  });
  resetCardSettings();
});

test('BACKLOG 108: live mode refuses a reload under izipay $5 minimum in the quote', async () => {
  const { accountId } = await seedCard(t.db);
  f.state.limits = { ...f.state.limits, minReload: 1_000_000n };
  try {
    // sandbox-recorded numbers (3%, polygon); the sandbox key has no Relay leg (BACKLOG 111)
    Object.assign(cardSettings, {
      mode: 'live',
      apiKey: 'izpk_test_x',
      topupFeeBps: 300,
      topupNetwork: 'polygon',
    });
    const err = await refusal(quoteReload(accountId, 4_990_000n));
    expect(err.message).toBe('The smallest reload is 5 USDC.');
    expect((await quoteReload(accountId, 5_000_000n)).supplier.onCardMicros).toBe(4_750_000n);
  } finally {
    resetCardSettings();
  }
});

test('F29: live with a Relay leg, the smallest-reload message states 5 USDC plus the Relay fee', async () => {
  const { accountId } = await seedCard(t.db);
  f.state.limits = { ...f.state.limits, minReload: 1_000_000n };
  const savedQuote = planDeps.quote;
  try {
    Object.assign(cardSettings, { mode: 'live', apiKey: 'izpk_live_not_real' });
    // Relay charges 1.293462 USDC over the output (chain-facts F37 shape), whatever the amount
    planDeps.quote = (async (p: { outUnits: bigint }) => ({
      details: {
        currencyIn: { amount: (6_000_000n + 1_293_462n).toString() },
        currencyOut: { amount: p.outUnits.toString() },
      },
    })) as unknown as typeof planDeps.quote;
    const fee = 1_300_000n + cardSettings.relayHeadroomMicros;
    const total = ((5_000_000n + fee + 9_999n) / 10_000n) * 10_000n;
    const usd = (m: bigint) => (Number(m) / 1e6).toString();
    const err = await refusal(quoteReload(accountId, 6_000_000n));
    expect(err.message).toBe(
      `The smallest reload is ${usd(total)} USDC: 5 USDC on the card plus the ${usd(fee)} USDC Relay fee.`,
    );
  } finally {
    planDeps.quote = savedQuote;
    resetCardSettings();
  }
});
