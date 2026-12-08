import { type Address, getAddress } from 'viem';
import { config } from '../config';
import {
  autoReloadPolicyAbi,
  feeSplitterAbi,
  hyperAddressRegistryAbi,
  hyvrStakingAbi,
  numberRegistryAbi,
  reloadEscrowAbi,
  rewardDistributorAbi,
  rewardVaultAbi,
} from '../shared/abi';

/** Hyvra contracts on CHAIN_ID. ABIs are generated from contracts/out (`bun run abi:export`), never hand-written. */
export const CONTRACTS = {
  escrow: { name: 'ReloadEscrow', abi: reloadEscrowAbi, env: 'RELOAD_ESCROW_ADDRESS' },
  distributor: { name: 'RewardDistributor', abi: rewardDistributorAbi, env: 'REWARD_DISTRIBUTOR_ADDRESS' },
  vault: { name: 'RewardVault', abi: rewardVaultAbi, env: 'REWARD_VAULT_ADDRESS' },
  splitter: { name: 'FeeSplitter', abi: feeSplitterAbi, env: 'FEE_SPLITTER_ADDRESS' },
  registry: { name: 'HyperAddressRegistry', abi: hyperAddressRegistryAbi, env: 'HYPER_REGISTRY_ADDRESS' },
  numbers: { name: 'NumberRegistry', abi: numberRegistryAbi, env: 'NUMBER_REGISTRY_ADDRESS' },
  autoreload: { name: 'AutoReloadPolicy', abi: autoReloadPolicyAbi, env: 'AUTORELOAD_POLICY_ADDRESS' },
  staking: { name: 'HYVRStaking', abi: hyvrStakingAbi, env: 'STAKING_ADDRESS' },
} as const;

export type ContractKey = keyof typeof CONTRACTS;
export const CONTRACT_KEYS = Object.keys(CONTRACTS) as ContractKey[];

type AddressSource = Partial<Record<(typeof CONTRACTS)[ContractKey]['env'], string>>;

/** Configured addresses by key (checksummed); unset contracts are absent. Staking only when STAKING_ADDRESS is set. */
export function contractAddresses(src: AddressSource = config): Partial<Record<ContractKey, Address>> {
  const out: Partial<Record<ContractKey, Address>> = {};
  for (const key of CONTRACT_KEYS) {
    const raw = src[CONTRACTS[key].env];
    if (raw) out[key] = getAddress(raw);
  }
  return out;
}

export function requireAddress(key: ContractKey, src: AddressSource = config): Address {
  const a = contractAddresses(src)[key];
  if (!a) throw new Error(`${CONTRACTS[key].env} is not set`);
  return a;
}

export const stakingEnabled = (src: AddressSource = config): boolean => !!contractAddresses(src).staking;
