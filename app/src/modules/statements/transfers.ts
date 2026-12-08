import { eq } from 'drizzle-orm';
import { type Address, getAddress, type Log, parseAbiItem, zeroAddress } from 'viem';
import { config } from '../../config';
import { db } from '../../db/client';
import { accounts, accountTransfers, kv } from '../../db/schema';
import { contractAddresses } from '../../lib/contracts';
import { logger } from '../../lib/logger';
import { logsClient } from '../../lib/viem';
import { allowFundingSource } from '../risk';

/**
 * Statement transfers (todo 17 R8, R14): USDC Transfer logs to or from Hyvra accounts, read by topic filter (two
 * getLogs per chunk), only up to head - INDEXER_CONFIRMATIONS so a stored row is never reorged away. Transfers with
 * the program's contracts are skipped (reload_orders and reward_leaves already hold them); mints and burns too.
 * A USDC arrival from outside Hyvra is `fund_in` and its sender is screened (16 allowFundingSource): a hit freezes.
 */
const TRANSFER = parseAbiItem('event Transfer(address indexed from, address indexed to, uint256 value)');
export const CURSOR_KEY = 'statements:transfers:cursor';
/** Addresses per topic filter (RPC request size). */
const ADDR_BATCH = 200;

type Client = {
  getBlockNumber(): Promise<bigint>;
  getBlock(a: { blockNumber: bigint }): Promise<{ timestamp: bigint }>;
  getLogs(a: {
    address: Address;
    event: typeof TRANSFER;
    args: { from?: Address[]; to?: Address[] };
    fromBlock: bigint;
    toBlock: bigint;
  }): Promise<Log[]>;
};

export const transferDeps = {
  client: logsClient as unknown as Client,
  usdc: (): Address => getAddress(config.USDC_ADDRESS),
  chainId: () => config.CHAIN_ID,
  confirmations: () => config.INDEXER_CONFIRMATIONS,
  chunk: () => config.LOG_CHUNK,
  startBlock: () => config.TRANSFERS_START_BLOCK || config.DEPLOY_BLOCK,
  programAddresses: (): string[] => Object.values(contractAddresses()).map((a) => a.toLowerCase()),
};

async function readCursor(): Promise<number | null> {
  const [row] = await db.select().from(kv).where(eq(kv.key, CURSOR_KEY));
  return row ? Number((row.value as { block: number }).block) : null;
}
async function writeCursor(block: number): Promise<void> {
  await db
    .insert(kv)
    .values({ key: CURSOR_KEY, value: { block } })
    .onConflictDoUpdate({ target: kv.key, set: { value: { block }, updatedAt: new Date() } });
}

type Decoded = { from: string; to: string; value: bigint; log: Log };
const decode = (l: Log): Decoded => {
  const t = l.topics;
  return {
    from: `0x${String(t[1]).slice(26)}`.toLowerCase(),
    to: `0x${String(t[2]).slice(26)}`.toLowerCase(),
    value: BigInt(l.data),
    log: l,
  };
};

/** One pass over at most LOG_CHUNK blocks. Returns the blocks covered and rows written. */
export async function indexTransfers(): Promise<{ from: number; to: number; rows: number } | null> {
  const { client } = transferDeps;
  const safe = Number(await client.getBlockNumber()) - transferDeps.confirmations();
  const cursor = await readCursor();
  const from = cursor === null ? Math.max(transferDeps.startBlock(), 0) : cursor + 1;
  if (from > safe) return null;
  const to = Math.min(from + transferDeps.chunk() - 1, safe);

  const accts = await db.select({ id: accounts.id, address: accounts.address }).from(accounts);
  const byAddr = new Map(accts.map((a) => [a.address.toLowerCase(), a.id]));
  const program = new Set([...transferDeps.programAddresses(), zeroAddress]);
  const seen = new Map<string, Decoded>();
  const addrs = [...byAddr.keys()] as Address[];
  for (let i = 0; i < addrs.length; i += ADDR_BATCH) {
    const batch = addrs.slice(i, i + ADDR_BATCH);
    for (const side of ['from', 'to'] as const) {
      const logs = await client.getLogs({
        address: transferDeps.usdc(),
        event: TRANSFER,
        args: { [side]: batch },
        fromBlock: BigInt(from),
        toBlock: BigInt(to),
      });
      for (const l of logs) seen.set(`${l.transactionHash}:${l.logIndex}`, decode(l));
    }
  }

  const times = new Map<bigint, Date>();
  const timeOf = async (n: bigint) => {
    let d = times.get(n);
    if (!d) {
      d = new Date(Number((await client.getBlock({ blockNumber: n })).timestamp) * 1000);
      times.set(n, d);
    }
    return d;
  };

  type Row = typeof accountTransfers.$inferInsert;
  const rows: Row[] = [];
  const toScreen: Array<{ source: Address; accountId: string }> = [];
  for (const d of seen.values()) {
    if (program.has(d.from) || program.has(d.to) || d.value === 0n) continue;
    const base = {
      chainId: transferDeps.chainId(),
      txHash: String(d.log.transactionHash).toLowerCase(),
      logIndex: Number(d.log.logIndex),
      amount: d.value.toString(),
      blockNumber: Number(d.log.blockNumber),
      at: await timeOf(d.log.blockNumber as bigint),
    };
    const sender = byAddr.get(d.from);
    const receiver = byAddr.get(d.to);
    if (sender)
      rows.push({ ...base, accountId: sender, kind: 'pay_out', counterparty: d.to as `0x${string}` });
    if (receiver) {
      rows.push({
        ...base,
        accountId: receiver,
        kind: sender ? 'pay_in' : 'fund_in',
        counterparty: d.from as `0x${string}`,
      });
      if (!sender) toScreen.push({ source: getAddress(d.from), accountId: receiver });
    }
  }
  await db.transaction(async (tx) => {
    if (rows.length > 0) await tx.insert(accountTransfers).values(rows).onConflictDoNothing();
  });
  for (const s of toScreen) {
    const r = await allowFundingSource(s.source, s.accountId);
    if (!r.ok)
      logger.warn({ accountId: s.accountId, reason: r.reason }, 'fund_in source screened: account frozen');
  }
  await writeCursor(to);
  return { from, to, rows: rows.length };
}
