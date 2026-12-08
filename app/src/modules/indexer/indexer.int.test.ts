// Integration: a real anvil chain (port 8545+60, --block-time 0.1), the real ReloadEscrow from contracts/out,
// the real indexer loop. Run with `bun run test:int` (needs anvil, Postgres and Redis).
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { type Subprocess, spawn } from 'bun';
import { eq } from 'drizzle-orm';
import {
  type Address,
  createPublicClient,
  createWalletClient,
  type Hex,
  http,
  keccak256,
  parseAbi,
  toHex,
} from 'viem';
import { foundry } from 'viem/chains';
import { setupTestDb, type TestDb } from '../../../test/db-setup';
import { accounts, indexedLogs, reloadOrders, usdcInflows } from '../../db/schema';
import { closeRedis, getRedis } from '../../lib/redis';
import { reloadEscrowAbi } from '../../shared/abi';
import { type IndexerDeps, runLoop, viemIndexerClient } from './indexer';

const PORT = 8545 + 60;
const RPC = `http://127.0.0.1:${PORT}`;
const OUT = new URL('../../../../contracts/out/', import.meta.url).pathname;
const artifact = (name: string) =>
  JSON.parse(readFileSync(`${OUT}${name}.sol/${name}.json`, 'utf8')) as {
    abi: never;
    bytecode: { object: Hex };
  };

let anvil: Subprocess;
let t: TestDb;
const pub = createPublicClient({ chain: foundry, transport: http(RPC) });
const wallet = createWalletClient({ chain: foundry, transport: http(RPC) });
let user: Address;
let filler: Address;
let escrow: Address;
let usdc: Address;
const controller = new AbortController();
let loop: Promise<void>;
const usdcAbi = parseAbi([
  'function mint(address to, uint256 amount)',
  'function approve(address spender, uint256 amount) returns (bool)',
]);

async function rpc(method: string, params: unknown[] = []): Promise<unknown> {
  const r = await fetch(RPC, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
  });
  const j = (await r.json()) as { result?: unknown; error?: { message: string } };
  if (j.error) throw new Error(j.error.message);
  return j.result;
}

async function deploy(name: string, args: unknown[] = []): Promise<Address> {
  const a = artifact(name);
  const hash = await wallet.deployContract({
    abi: a.abi,
    bytecode: a.bytecode.object,
    args,
    account: user,
  } as never);
  const rc = await pub.waitForTransactionReceipt({ hash, pollingInterval: 50 });
  if (!rc.contractAddress) throw new Error(`deploy ${name} failed`);
  return rc.contractAddress;
}

const cardRef = keccak256(toHex('card:int'));
let orderSeq = 0;
async function open(amount: bigint): Promise<Hex> {
  return wallet.writeContract({
    address: escrow,
    abi: reloadEscrowAbi,
    functionName: 'open',
    args: [cardRef, amount, keccak256(toHex(`order:int:${++orderSeq}:${Date.now()}`))],
    account: user,
  });
}

beforeAll(async () => {
  anvil = spawn(['anvil', '--port', String(PORT), '--block-time', '0.1', '--silent'], {
    stdout: 'ignore',
    stderr: 'ignore',
  });
  for (let i = 0; ; i++) {
    try {
      await rpc('eth_chainId');
      break;
    } catch {
      if (i > 100) throw new Error('anvil did not start');
      await new Promise((r) => setTimeout(r, 100));
    }
  }
  const accts = (await rpc('eth_accounts')) as Address[];
  user = accts[0] as Address;
  filler = accts[1] as Address;
  t = await setupTestDb();
  await t.reset();
  usdc = await deploy('MockUSDC');
  const sink = '0x000000000000000000000000000000000000beef';
  escrow = await deploy('ReloadEscrow', [
    usdc,
    filler,
    filler,
    sink,
    sink,
    50,
    900n,
    {
      minReload: 1_000_000n,
      maxPerReload: 1_000_000_000n,
      maxPerAccountDay: 1_000_000_000_000n,
      maxGlobalDay: 10_000_000_000_000n,
    },
  ]);
  const deployBlock = Number(await rpc('eth_blockNumber'));
  for (const h of [
    await wallet.writeContract({
      address: usdc,
      abi: usdcAbi,
      functionName: 'mint',
      args: [user as Address, 10n ** 15n],
      account: user,
    }),
    await wallet.writeContract({
      address: usdc,
      abi: usdcAbi,
      functionName: 'approve',
      args: [escrow, 2n ** 255n],
      account: user,
    }),
    await wallet.writeContract({
      address: escrow,
      abi: reloadEscrowAbi,
      functionName: 'bindCard',
      args: [cardRef, user as Address],
      account: filler,
    }),
  ])
    await pub.waitForTransactionReceipt({ hash: h, pollingInterval: 50 });
  await t.db.insert(accounts).values({ address: (user as string).toLowerCase() as Hex });
  const deps: IndexerDeps = {
    client: viemIndexerClient({ escrow }, pub as never),
    db: t.db,
    redis: getRedis(),
    contracts: { escrow },
    addresses: [escrow],
    chainId: 31337,
    deployBlock,
    confirmations: 2,
    logChunk: 2000,
    tokens: { usdc, khype: '0x248888d396a546a69a188f3deb476964e581e9d0' },
    lockKey: `lock:indexer:int:${crypto.randomUUID()}`,
  };
  loop = runLoop(deps, controller.signal);
}, 30_000);

afterAll(async () => {
  controller.abort();
  await loop;
  anvil?.kill();
  await t?.close();
  await closeRedis();
});

async function waitFor<T>(fn: () => Promise<T | undefined>, ms = 5000): Promise<T> {
  const until = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v !== undefined) return v;
    if (Date.now() > until) throw new Error('timed out');
    await new Promise((r) => setTimeout(r, 5));
  }
}

const orderRow = async (id: bigint) =>
  (await t.db.select().from(reloadOrders).where(eq(reloadOrders.id, id)))[0];

describe('indexer on anvil', () => {
  test('USDC mint into the known account lands in usdc_inflows (real getLogs topic filter)', async () => {
    const row = await waitFor(async () => (await t.db.select().from(usdcInflows))[0]);
    expect(row.toAddress).toBe((user as string).toLowerCase() as Hex);
    expect(row.fromAddress).toBe(`0x${'00'.repeat(20)}`);
    expect(row.amount).toBe((10n ** 15n).toString());
    expect(row.at.getTime()).toBeGreaterThan(Date.now() - 3_600_000);
  });

  test('events land under 1s', async () => {
    const latencies: number[] = [];
    for (let i = 0; i < 20; i++) {
      const sent = Date.now();
      const hash = await open(1_000_000n + BigInt(i));
      const rc = await waitFor(async () => pub.getTransactionReceipt({ hash }).catch(() => undefined));
      expect(rc.status).toBe('success');
      const id = BigInt(rc.logs[rc.logs.length - 1]?.topics[1] as Hex);
      await waitFor(async () => orderRow(id));
      latencies.push(Date.now() - sent);
    }
    latencies.sort((a, b) => a - b);
    const p95 = latencies[Math.ceil(0.95 * latencies.length) - 1] as number;
    console.log(`indexer latency ms: p50 ${latencies[9]} p95 ${p95} max ${latencies[19]}`);
    expect(p95).toBeLessThan(1000);
  }, 60_000);

  test('reorg rolls back provisional logs', async () => {
    // pause mining so the replaced blocks are exactly the last 3
    await rpc('evm_setIntervalMining', [0]);
    const snap = (await rpc('evm_snapshot')) as string;
    const hash = await open(7_000_000n);
    await rpc('evm_mine');
    await rpc('evm_mine');
    await rpc('evm_mine');
    const rc = await pub.getTransactionReceipt({ hash });
    const id = BigInt(rc.logs[rc.logs.length - 1]?.topics[1] as Hex);
    const provisional = await waitFor(async () => orderRow(id));
    expect(provisional.amount).toBe('7000000');
    const head = Number(await rpc('eth_blockNumber'));
    // the 3 blocks are replaced: the same order id now opens with another amount in a longer chain
    await rpc('evm_revert', [snap]);
    await open(9_000_000n);
    for (let i = 0; i < 4; i++) await rpc('evm_mine');
    expect(Number(await rpc('eth_blockNumber'))).toBeGreaterThan(head);
    const replaced = await waitFor(async () => {
      const r = await orderRow(id);
      return r?.amount === '9000000' ? r : undefined;
    });
    expect(replaced.status).toBe('open');
    // exactly one indexed log for that order: the old one was rolled back
    const logs = await t.db.select().from(indexedLogs).where(eq(indexedLogs.event, 'Opened'));
    expect(logs).toHaveLength(21);
    expect(new Set(logs.map((l) => l.txHash)).has((hash as string).toLowerCase())).toBe(false);
    await rpc('evm_setIntervalMining', [1]);
  }, 30_000);
});
