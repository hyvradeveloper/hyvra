import { type Chain, defineChain } from 'viem';

export class UnknownChain extends Error {
  constructor(public readonly chainId: number) {
    super(`unknown chain id ${chainId}`);
    this.name = 'UnknownChain';
  }
}

const MULTICALL3 = { address: '0xcA11bde05977b3631167028862bE2a173976CA11' } as const;
const HYPE = { name: 'HYPE', symbol: 'HYPE', decimals: 18 } as const;

/** Elysium mainnet. Chain facts: docs research (todo 00), checked 2026-12-07. */
export const ELYSIUM: Chain = defineChain({
  id: 99901,
  name: 'Elysium',
  nativeCurrency: HYPE,
  rpcUrls: { default: { http: ['https://rpc.elysium.kinetiq.xyz'] } },
  contracts: { multicall3: MULTICALL3 },
});

export const ELYSIUM_TESTNET: Chain = defineChain({
  id: 99801,
  name: 'Elysium Testnet',
  nativeCurrency: HYPE,
  rpcUrls: { default: { http: ['https://testnet-rpc.elysium.kinetiq.xyz'] } },
  contracts: { multicall3: MULTICALL3 },
  testnet: true,
});

export const HYPEREVM: Chain = defineChain({
  id: 999,
  name: 'HyperEVM',
  nativeCurrency: HYPE,
  rpcUrls: { default: { http: ['https://rpc.hyperliquid.xyz/evm'] } },
});

export const HYPEREVM_TESTNET: Chain = defineChain({
  id: 998,
  name: 'HyperEVM Testnet',
  nativeCurrency: HYPE,
  rpcUrls: { default: { http: ['https://rpc.hyperliquid-testnet.xyz/evm'] } },
  testnet: true,
});

/** Chain id of a local anvil fork of any of the chains above. */
export const LOCAL_FORK_CHAIN_ID = 31337;

export const ANVIL: Chain = defineChain({
  id: LOCAL_FORK_CHAIN_ID,
  name: 'Local fork',
  nativeCurrency: HYPE,
  rpcUrls: { default: { http: ['http://127.0.0.1:8545'] } },
  contracts: { multicall3: MULTICALL3 },
});

const BY_ID = new Map<number, Chain>(
  [ELYSIUM, ELYSIUM_TESTNET, HYPEREVM, HYPEREVM_TESTNET, ANVIL].map((c) => [c.id, c]),
);

/** The chain with this id; throws UnknownChain for anything but the five above. */
export function chainById(id: number): Chain {
  const chain = BY_ID.get(id);
  if (!chain) throw new UnknownChain(id);
  return chain;
}
