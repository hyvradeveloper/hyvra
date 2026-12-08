/**
 * Todo 21 (R12): one shipped reward run for an account the browser pass created, in-process against the running fork
 * (same code the worker's runner uses: startRun + runToEnd), because the worker only runs it at the scheduled day and
 * the fork clock is not the wall clock. Steps: a card purchase in the mock supplier -> the card sync -> fees into the
 * FeeSplitter (80% to the RewardVault) -> a closed epoch window around the purchase -> startRun/runToEnd.
 *   bun --env-file=.fork/backend.env.fork run scripts/fork/web-reward-run.ts <account address> <spend USDC>
 * Prints one JSON line: { epoch, last }. Fork only (assertFork).
 */
import { type Address, createWalletClient, erc20Abi, http, parseUnits } from 'viem';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { feeSplitterAbi } from '../../src/shared/abi';
import { fund } from './fund';
import { assertFork, ELY_CHAIN, elyUrl, FACTS, readRecord, rpc } from './lib';

const [, , addressArg, spendArg] = process.argv;
if (!addressArg || !spendArg) throw new Error('usage: web-reward-run.ts <account address> <spend USDC>');
const ely = elyUrl();
await assertFork(ely, ELY_CHAIN);
const HOUR = 3_600_000;

const { db } = await import('../../src/db/client');
const schema = await import('../../src/db/schema');
const { eq, sql } = await import('drizzle-orm');
const { syncPass } = await import('../../src/modules/cards/reconcile');
const { rewardSettings } = await import('../../src/modules/rewards/tiers');
const { runnerDeps } = await import('../../src/modules/runner/steps');
const { startRun, runToEnd, LOCK_KEY } = await import('../../src/modules/runner/run');
const { getRedis } = await import('../../src/lib/redis');

const [acct] = await db
  .select({ id: schema.accounts.id })
  .from(schema.accounts)
  .where(sql`${schema.accounts.address} = decode(${addressArg.toLowerCase().slice(2)}, 'hex')`);
if (!acct) throw new Error(`no account ${addressArg}`);
const [card] = await db.select().from(schema.cards).where(eq(schema.cards.accountId, acct.id));
if (!card?.providerCardId) throw new Error('the account has no card');

// 1. a purchase on the card, pulled in by the shipped sync
// dated 3 h before the closed window's end: the indexer gate needs the window end to be behind the chain head
const end = new Date(Math.floor((Date.now() - HOUR) / HOUR) * HOUR);
const spent = spendArg.includes('.') ? spendArg : `${spendArg}.00`;
await getRedis().rpush(
  `cards:mock:izipay:mock:fork:txns:${card.providerCardId}`,
  JSON.stringify({
    transaction_id: `sp_fork_${Date.now()}`,
    amount: spent,
    is_credit: false,
    currency: 'USD',
    mcc: '5814',
    status: 'completed',
    occurred_at: new Date(end.getTime() - 3 * HOUR).toISOString(),
    merchant: 'Fork coffee',
  }),
);
await syncPass();
// the card feed counts as complete when the card synced at least every REWARD_FEED_GAP_SEC across the window
// (card_balances rows): this window is in the past, so write the hourly sync rows it would have had
await db
  .insert(schema.cardBalances)
  .values(
    Array.from({ length: 24 }, (_, i) => ({
      cardId: card.id,
      at: new Date(end.getTime() - i * HOUR),
      balance: '0',
    })),
  )
  .onConflictDoNothing();

// the page saved the mix just now, but the reward window is in the past and a mix counts from its save time
// (rewards/mix.ts mixesAt): date this account's saved mix before the window, as if it were saved a few days ago
const savedAt = new Date(end.getTime() - 72 * HOUR);
await db.execute(
  sql`update audit_log set created_at = ${savedAt.toISOString()}::timestamptz where action = 'rewards.setMix' and subject = ${acct.id}`,
);
await db.execute(
  sql`update reward_prefs set updated_at = ${savedAt.toISOString()}::timestamptz where account_id = ${acct.id}`,
);

// 2. fees: real USDC into the FeeSplitter, split() by anyone; 80% lands in the RewardVault
const rec = readRecord();
const splitter = rec.phase1.addresses.feeSplitter as Address;
const bankKey = generatePrivateKey();
const bank = privateKeyToAccount(bankKey);
await fund([bank.address], 10n ** 21n, parseUnits('1600', 6));
const wallet = createWalletClient({ account: bank, transport: http(ely) });
const chain = {
  id: 31337,
  name: 'fork',
  nativeCurrency: { name: 'HYPE', symbol: 'HYPE', decimals: 18 },
  rpcUrls: { default: { http: [ely] } },
} as const;
const send = async (to: Address, abi: unknown, fn: string, args: unknown[]) => {
  const hash = await wallet.writeContract({
    chain,
    address: to,
    abi: abi as never,
    functionName: fn as never,
    args: args as never,
  });
  for (let i = 0; i < 60; i++) {
    const r = await rpc<{ status: string } | null>(ely, 'eth_getTransactionReceipt', [hash]);
    if (r) {
      if (r.status !== '0x1') throw new Error(`${fn} reverted (${hash})`);
      return hash;
    }
    await new Promise((r2) => setTimeout(r2, 500));
  }
  throw new Error(`${fn} not mined`);
};
await send(FACTS.usdc as Address, erc20Abi, 'transfer', [splitter, parseUnits('1500', 6)]);
await send(splitter, feeSplitterAbi, 'split', []);

// 3. epoch windows: epoch 1 = [launch, launch + 24 h) holds the purchase; the run starts after it closed
const [mx] = await db
  .select({ m: sql<number>`coalesce(max(${schema.epochs.epoch}), 0)` })
  .from(schema.epochs);
const base = Number(mx?.m ?? 0);
// epoch base+1 = [end - 24 h, end): the purchase is inside, the window is closed and behind the chain head
const launch = new Date(end.getTime() - (base + 1) * 24 * HOUR);
rewardSettings.launchEpochStart = launch.toISOString();
rewardSettings.hypercoreRoute = true;
runnerDeps.now = () => new Date(end.getTime() + HOUR);
await getRedis().del(LOCK_KEY);

// Kyber warm-up as 20c does: the first estimate of a route makes anvil fetch the pool slots (can outlast the app's RPC timeout)
const shippedSign = runnerDeps.sign;
runnerDeps.sign = (async (who: never, tx: { to: Address; data: `0x${string}`; value?: bigint }) => {
  await rpc(ely, 'eth_estimateGas', [
    { from: runnerDeps.address(who), to: tx.to, data: tx.data, value: `0x${(tx.value ?? 0n).toString(16)}` },
  ]).catch(() => undefined);
  return shippedSign(who, tx as never);
}) as never;

const { epoch } = await startRun({ now: runnerDeps.now() });
const last = await runToEnd(epoch);
console.log(JSON.stringify({ epoch, last }));
process.exit(0);
