import { type Address, decodeEventLog, erc20Abi, type Log } from 'viem';
import { CONTRACTS, type ContractKey } from '../../lib/contracts';

/** The USDC token: its Transfer logs into known accounts are indexed for R4 inflow screening (BACKLOG 42). */
export const USDC_KEY = 'usdc';
export type SourceKey = ContractKey | typeof USDC_KEY;

/** A decoded log with the emitting contract's key. ABIs come from src/shared/abi (generated from contracts/out). */
export type IndexedLog = {
  contract: SourceKey;
  address: Address;
  eventName: string;
  args: Record<string, unknown>;
  blockNumber: number;
  blockHash: string;
  logIndex: number;
  transactionHash: string;
};

/** Decodes with the ABI of the contract at `log.address`. Throws on an unknown address or undecodable data. */
export function decodeLog(log: Log, byAddress: Map<string, SourceKey>): IndexedLog {
  const key = byAddress.get(log.address.toLowerCase());
  if (!key) throw new Error('log from an unknown address');
  const abi = key === USDC_KEY ? erc20Abi : CONTRACTS[key].abi;
  const d = decodeEventLog({ abi, data: log.data, topics: log.topics, strict: true });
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
