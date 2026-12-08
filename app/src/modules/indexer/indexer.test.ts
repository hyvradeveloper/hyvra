import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { eq } from 'drizzle-orm';
import { type Address, erc20Abi, type Log } from 'viem';
import { setupTestDb, type TestDb } from '../../../test/db-setup';
import { accounts, auditLog, indexedLogs, kv, reloadOrders, riskEvents, usdcInflows } from '../../db/schema';
import { closeRedis, getRedis } from '../../lib/redis';
import { CURSOR_KEY } from './cursor';
import { HANDLERS, jsonSafe } from './handlers';
import { fetchChunk, type IndexerDeps, MIN_CHUNK, POLL_MS, runLoop, runOnce } from './indexer';
import { mockChain, openedArgs, rawLog, reloadEscrowAbi } from './testkit';

let t: TestDb;
const ESCROW = '0x00000000000000000000000000000000000e5c00' as Address;
const ALICE = '0x00000000000000000000000000000000000a11ce' as Address;
const BOB = '0x0000000000000000000000000000000000000b0b' as Address;
const USDC = '0xb47c4C8F73F009CC0C0d3f92B388d13E293F0B65' as Address;
const SENDER = '0x0000000000000000000000000000000000005e4d' as Address;

beforeAll(async () => {
  t = await setupTestDb();
});
beforeEach(async () => {
  await t.reset();
  await t.db.insert(accounts).values({ address: ALICE });
});
afterAll(async () => {
  await t.close();
  await closeRedis();
});

function deps(client: IndexerDeps['client'], over: Partial<IndexerDeps> = {}): IndexerDeps {
  return {
    client,
    db: t.db,
    redis: getRedis(),
    contracts: { escrow: ESCROW },
    addresses: [ESCROW],
    chainId: 31337,
    deployBlock: 1,
    confirmations: 2,
    logChunk: 2000,
    tokens: {
      usdc: USDC,
      khype: '0x248888d396a546a69a188f3deb476964e581e9d0',
    },
    sleep: async () => {},
    ...over,
  };
}

const opened = (
  chain: ReturnType<typeof mockChain>,
  id: bigint,
  account: Address,
  block: number,
  logIndex = 0,
) =>
  rawLog({
    address: ESCROW,
    abi: reloadEscrowAbi as never,
    eventName: 'Opened',
    args: openedArgs(id, account),
    block,
    logIndex,
    blockHash: chain.state.hashOf(block),
  });

const transfer = (
  chain: ReturnType<typeof mockChain>,
  to: Address,
  block: number,
  value = 5_000_000n,
  logIndex = 0,
) =>
  rawLog({
    address: USDC,
    abi: erc20Abi as never,
    eventName: 'Transfer',
    args: { from: SENDER, to, value },
    block,
    logIndex,
    blockHash: chain.state.hashOf(block),
  });

describe('indexer', () => {
  test('chunk halving and backoff', async () => {
    expect(POLL_MS).toBe(250);
    const ranges: number[] = [];
    const sleeps: number[] = [];
    let rateLimited = 2;
    const client = {
      ...mockChain().client,
      async getLogs({ fromBlock, toBlock }: { fromBlock: bigint; toBlock: bigint }) {
        if (rateLimited-- > 0) throw new Error('HTTP 429 Too Many Requests');
        const span = Number(toBlock - fromBlock) + 1;
        ranges.push(span);
        if (span > 300) throw new Error('query returned more than 10000 results');
        return [] as Log[];
      },
    };
    const d = deps(client, { sleep: async (ms) => void sleeps.push(ms) });
    const r = await fetchChunk(d, 1, 100_000, 2000);
    expect(ranges).toEqual([2000, 1000, 500, 250]);
    expect(r.chunk).toBe(250);
    expect(r.to).toBe(250);
    expect(sleeps).toEqual([250, 500]); // backoff on 429, same range, no shrink
    // never below MIN_CHUNK: a range error at the floor is thrown
    const always = {
      ...client,
      async getLogs(): Promise<Log[]> {
        throw new Error('block range is too wide');
      },
    };
    await expect(fetchChunk(deps(always), 1, 100_000, 40)).rejects.toThrow(/too wide/);
    expect(MIN_CHUNK).toBe(10);
    // rate limit that never stops gives up after the backoff budget
    const limited = {
      ...client,
      async getLogs(): Promise<Log[]> {
        throw new Error('rate limit exceeded');
      },
    };
    await expect(fetchChunk(deps(limited), 1, 10, 40)).rejects.toThrow(/rate limit/);
  });

  test('duplicate log is a no-op', async () => {
    const chain = mockChain();
    chain.state.head = 10;
    chain.state.logs.push(opened(chain, 1n, ALICE, 5));
    const d = deps(chain.client);
    const r = await runOnce(d);
    expect(r).toMatchObject({ from: 1, to: 10, logs: 1, reorg: false });
    const before = await t.db.select().from(reloadOrders);
    expect(before).toHaveLength(1);
    expect(before[0]).toMatchObject({ id: 1n, status: 'open', amount: '10000000', fee: '50000' });
    // forget the cursor: the same log is fetched and applied again
    await t.db.delete(kv).where(eq(kv.key, CURSOR_KEY));
    await t.db.update(reloadOrders).set({ status: 'filled' }); // a later state must survive the replay
    await runOnce(d);
    expect(await t.db.select().from(indexedLogs)).toHaveLength(1);
    const after = await t.db.select().from(reloadOrders);
    expect(after[0]?.status).toBe('filled');
    expect(await t.db.select().from(riskEvents)).toHaveLength(0);
  });

  test('malformed log sorted first, the rest apply', async () => {
    const chain = mockChain();
    chain.state.head = 10;
    const good = opened(chain, 3n, ALICE, 4, 2);
    const unknownAccount = opened(chain, 2n, BOB, 4, 1);
    const malformed = { ...opened(chain, 1n, ALICE, 4, 0), data: '0xdeadbeef' } as Log;
    const filledUnknown = rawLog({
      address: ESCROW,
      abi: reloadEscrowAbi as never,
      eventName: 'Filled',
      args: { id: 99n, providerRefHash: `0x${'11'.repeat(32)}` },
      block: 6,
      logIndex: 0,
      blockHash: chain.state.hashOf(6),
    });
    chain.state.logs.push(good, filledUnknown, unknownAccount, malformed);
    const r = await runOnce(deps(chain.client));
    expect(r.logs).toBe(4);
    const orders = await t.db.select().from(reloadOrders);
    expect(orders.map((o) => o.id)).toEqual([3n]);
    const skips = await t.db.select().from(riskEvents).where(eq(riskEvents.kind, 'indexer_skip'));
    expect(skips.map((s) => (s.detail as { reason: string }).reason).sort()).toEqual([
      'undecodable log (DecodeLogDataMismatch)',
      'unknown account',
      'unknown reload order',
    ]);
    // every log is recorded once, so a skip is never retried forever
    expect(await t.db.select().from(indexedLogs)).toHaveLength(4);
  });

  test('reorg rolls back provisional logs (unit)', async () => {
    const chain = mockChain();
    chain.state.head = 10;
    chain.state.logs.push(opened(chain, 1n, ALICE, 9));
    const d = deps(chain.client);
    await runOnce(d);
    expect(await t.db.select().from(reloadOrders)).toHaveLength(1);
    expect(await t.db.select().from(auditLog)).toHaveLength(0);
    // blocks 8.. are replaced; the order now opens in block 11 with another amount
    chain.state.reorg(8);
    chain.state.head = 12;
    chain.state.logs.push(
      rawLog({
        address: ESCROW,
        abi: reloadEscrowAbi as never,
        eventName: 'Opened',
        args: openedArgs(1n, ALICE, 20_000_000n),
        block: 11,
        logIndex: 0,
        blockHash: chain.state.hashOf(11),
      }),
    );
    const r = await runOnce(d);
    expect(r.reorg).toBe(true);
    const rows = await t.db.select().from(reloadOrders);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.amount).toBe('20000000');
    const logs = await t.db.select().from(indexedLogs);
    expect(logs.map((l) => l.blockNumber)).toEqual([11]);
    // a reorg that removes the log entirely deletes the provisional row
    chain.state.reorg(11);
    chain.state.head = 13;
    await runOnce(d);
    expect(await t.db.select().from(reloadOrders)).toHaveLength(0);
  });

  test('second instance does not run', async () => {
    const lockKey = `lock:indexer:test:${crypto.randomUUID()}`;
    const a = mockChain();
    const b = mockChain();
    a.state.head = 3;
    b.state.head = 3;
    const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, Math.min(ms, 20)));
    const ca = new AbortController();
    const cb = new AbortController();
    const la = runLoop(deps(a.client, { lockKey, sleep, lockTtlMs: 600 }), ca.signal);
    while (a.state.calls.getBlockNumber === 0) await sleep(5);
    const lb = runLoop(deps(b.client, { lockKey, sleep, lockTtlMs: 600 }), cb.signal);
    await new Promise((r) => setTimeout(r, 900)); // longer than the TTL: renewal keeps A's lock
    expect(a.state.calls.getBlockNumber).toBeGreaterThan(5);
    expect(b.state.calls.getBlockNumber).toBe(0);
    ca.abort();
    await la;
    // A released the lock: B takes over
    while (b.state.calls.getBlockNumber === 0) await sleep(5);
    cb.abort();
    await lb;
    expect(await getRedis().get(lockKey)).toBeNull();
  });

  test('USDC inflow into a known account is indexed with its block time; an unknown recipient is not', async () => {
    const chain = mockChain();
    chain.state.head = 10;
    chain.state.logs.push(transfer(chain, ALICE, 4), transfer(chain, BOB, 5));
    const r = await runOnce(deps(chain.client));
    expect(r.logs).toBe(1);
    const rows = await t.db.select().from(usdcInflows);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      chainId: 31337,
      blockNumber: 4,
      fromAddress: SENDER,
      toAddress: ALICE,
      amount: '5000000',
      at: new Date((1_800_000_000 + 4) * 1000),
    });
    // BOB has no account: the transfer is never fetched, so no inflow, log or skip row
    const logs = await t.db.select().from(indexedLogs);
    expect(logs.map((l) => [l.contract, l.event, l.blockNumber])).toEqual([['usdc', 'Transfer', 4]]);
    expect(await t.db.select().from(riskEvents)).toHaveLength(0);
  });

  test('reorg removes the USDC inflow row', async () => {
    const chain = mockChain();
    chain.state.head = 10;
    chain.state.logs.push(transfer(chain, ALICE, 9));
    const d = deps(chain.client);
    await runOnce(d);
    expect(await t.db.select().from(usdcInflows)).toHaveLength(1);
    chain.state.reorg(8);
    chain.state.head = 12;
    const r = await runOnce(d);
    expect(r.reorg).toBe(true);
    expect(await t.db.select().from(usdcInflows)).toHaveLength(0);
    expect(await t.db.select().from(indexedLogs)).toHaveLength(0);
  });
});

describe('audit details are JSON-safe at any depth (BACKLOG 71.5)', () => {
  test('PolicyInstalled with its uint128 config tuple writes the audit row', async () => {
    const cfg = {
      cardRef: `0x${'11'.repeat(32)}`,
      floor: 5_000_000n,
      target: 20_000_000n,
      dailyCap: 100_000_000n,
    };
    expect(JSON.parse(JSON.stringify(jsonSafe({ a: [1n, { b: 2n }], cfg })))).toEqual({
      a: ['1', { b: '2' }],
      cfg: { cardRef: cfg.cardRef, floor: '5000000', target: '20000000', dailyCap: '100000000' },
    });
    const handler = HANDLERS['autoreload:PolicyInstalled'];
    if (!handler) throw new Error('no PolicyInstalled handler');
    await t.db.transaction(async (tx) => {
      await handler(
        {
          contract: 'autoreload',
          address: ESCROW,
          eventName: 'PolicyInstalled',
          args: { account: ALICE, permissionId: `0x${'22'.repeat(32)}`, config: cfg },
          blockNumber: 7,
          blockHash: `0x${'33'.repeat(32)}`,
          logIndex: 0,
          transactionHash: `0x${'44'.repeat(32)}`,
        },
        tx as never,
        {
          blockTime: () => new Date(),
          reads: new Map(),
          tokens: { usdc: USDC, khype: USDC },
          chainId: 31337,
        },
      );
    });
    const [row] = await t.db.select().from(auditLog);
    if (!row) throw new Error('no audit row');
    expect(row.action).toBe('autoreload.PolicyInstalled');
    expect((row.details as { config: Record<string, string> }).config.dailyCap).toBe('100000000');
  });
});
