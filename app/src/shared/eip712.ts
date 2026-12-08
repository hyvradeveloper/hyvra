import type { Address } from 'viem';

/** EIP-712 domain for a Hyvra contract. Every domain name starts with "Hyvra" and version is "1". */
export function hyvraDomain(name: `Hyvra${string}`, chainId: number, verifyingContract: Address) {
  return { name, version: '1', chainId, verifyingContract } as const;
}
