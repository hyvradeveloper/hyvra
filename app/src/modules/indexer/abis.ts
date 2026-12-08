import { type Address, decodeEventLog, type Log } from 'viem';
import { CONTRACTS, type ContractKey } from '../../lib/contracts';

/** A decoded log with the emitting contract's key. ABIs come from src/shared/abi (generated from contracts/out). */
export type IndexedLog = {
  contract: ContractKey;
  address: Address;
  eventName: string;
  args: Record<string, unknown>;
  blockNumber: number;
  blockHash: string;
  logIndex: number;
  transactionHash: string;
};

/** Decodes with the ABI of the contract at `log.address`. Throws on an unknown address or undecodable data. */
export function decodeLog(log: Log, byAddress: Map<string, ContractKey>): IndexedLog {
  const key = byAddress.get(log.address.toLowerCase());
  if (!key) throw new Error('log from an unknown address');
  const d = decodeEventLog({ abi: CONTRACTS[key].abi, data: log.data, topics: log.topics, strict: true });
  return {
    contract: key,
    address: log.address,
    eventName: d.eventName as string,
    args: (d.args ?? {}) as Record<string, unknown>,
    blockNumber: Number(log.blockNumber),
    blockHash: String(log.blockHash).toLowerCase(),
    logIndex: Number(log.logIndex),
    transactionHash: String(log.transactionHash).toLowerCase(),
  };
}
