import {
  type Abi,
  type Address,
  encodeAbiParameters,
  encodeEventTopics,
  type Hex,
  keccak256,
  type Log,
  toHex,
} from 'viem';
import { reloadEscrowAbi } from '../../shared/abi';
import type { IndexerClient } from './indexer';

/** An in-memory chain for indexer unit tests: blocks with hashes, logs, and a movable head. */
export function mockChain() {
  let forks = 0;
  const forkOf = new Map<number, number>();
  const hashOf = (n: number): Hex => keccak256(toHex(`block:${n}:${forkOf.get(n) ?? 0}`));
  const logs: Log[] = [];
  const state = {
    head: 0,
    calls: { getBlockNumber: 0, getLogs: 0 },
    logs,
    hashOf,
    /** Replace every block from `from` up to the head (a reorg): new hashes, those blocks' logs dropped. */
    reorg(from: number) {
      forks++;
      for (let n = from; n <= state.head + 64; n++) forkOf.set(n, forks);
      for (let i = logs.length - 1; i >= 0; i--) if (Number(logs[i]?.blockNumber) >= from) logs.splice(i, 1);
    },
  };
  const client: IndexerClient = {
    async getBlockNumber() {
      state.calls.getBlockNumber++;
      return BigInt(state.head);
    },
    async getBlock({ blockNumber }) {
      const n = Number(blockNumber);
      if (n > state.head) throw new Error('block not found');
      return { number: blockNumber, hash: hashOf(n), timestamp: BigInt(1_800_000_000 + n) };
    },
    async getLogs({ fromBlock, toBlock }) {
      state.calls.getLogs++;
      return logs.filter((l) => (l.blockNumber ?? 0n) >= fromBlock && (l.blockNumber ?? 0n) <= toBlock);
    },
    async readTier() {
      return 1;
    },
    async readBalance() {
      return 0n;
    },
  };
  return { state, client };
}

let txCounter = 0;
/** Builds a raw log the way an RPC returns it. */
export function rawLog(opts: {
  address: Address;
  abi: Abi;
  eventName: string;
  args: Record<string, unknown>;
  block: number;
  logIndex: number;
  blockHash: Hex;
}): Log {
  const ev = opts.abi.find((x) => x.type === 'event' && x.name === opts.eventName) as unknown as {
    inputs: { name: string; type: string; indexed?: boolean }[];
  };
  const topics = encodeEventTopics({
    abi: opts.abi,
    eventName: opts.eventName,
    args: opts.args,
  } as never) as [Hex, ...Hex[]];
  const plain = ev.inputs.filter((i) => !i.indexed);
  const data = encodeAbiParameters(plain as never, plain.map((i) => opts.args[i.name]) as never);
  return {
    address: opts.address,
    topics,
    data,
    blockNumber: BigInt(opts.block),
    blockHash: opts.blockHash,
    logIndex: opts.logIndex,
    transactionHash: keccak256(toHex(`tx:${++txCounter}`)),
    transactionIndex: 0,
    removed: false,
  } as Log;
}

export const openedArgs = (id: bigint, account: Address, amount = 10_000_000n) => ({
  id,
  account,
  cardRef: keccak256(toHex(`card:${account}`)),
  amount,
  fee: amount / 200n,
  orderRef: keccak256(toHex(`order:${id}`)),
  deadline: 1_800_000_900n,
});

export { reloadEscrowAbi };
