// Writes contracts/test/fixtures/link-sig-vector.json: three EIP-712 LinkHyperAddress signatures made with viem
// (the app's pinned version), so the contract test proves the backend and the chain agree on the digest.
// Deterministic: fixed test key, accounts, chain ids and verifying contract. Run: bun run scripts/gen-link-sig-vector.ts
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { type Address, type Hex, hashTypedData } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { hyvraDomain } from '../src/shared/eip712';

// Anvil default account 1; public, never funded on a real chain.
const HYPER_TEST_KEY: Hex = '0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d'; // test-key

/** Address the contract test deploys the registry to (forge deployCodeTo). */
export const VERIFYING_CONTRACT: Address = '0x00000000000000000000000000000000000c0de5';

export const linkTypes = {
  LinkHyperAddress: [
    { name: 'account', type: 'address' },
    { name: 'hyperAddress', type: 'address' },
    { name: 'nonce', type: 'uint256' },
  ],
} as const;

export function linkDomain(chainId: number, verifyingContract: Address) {
  return hyvraDomain('HyvraHyperAddressRegistry', chainId, verifyingContract);
}

const cases: { chainId: number; account: Address; nonce: bigint }[] = [
  { chainId: 99901, account: '0x000000000000000000000000000000000000a11c', nonce: 0n },
  { chainId: 99801, account: '0x0000000000000000000000000000000000000b0b', nonce: 0n },
  { chainId: 31337, account: '0x0000000000000000000000000000000000000ca1', nonce: 1n },
];

async function main(): Promise<void> {
  const signer = privateKeyToAccount(HYPER_TEST_KEY);
  const vectors = [];
  for (const c of cases) {
    const domain = linkDomain(c.chainId, VERIFYING_CONTRACT);
    const message = { account: c.account, hyperAddress: signer.address, nonce: c.nonce };
    const signature = await signer.signTypedData({
      domain,
      types: linkTypes,
      primaryType: 'LinkHyperAddress',
      message,
    });
    const digest = hashTypedData({ domain, types: linkTypes, primaryType: 'LinkHyperAddress', message });
    vectors.push({
      // One vector per line with this marker: the public guard reads 32-byte hex on a marked line as not a key.
      note: '# not-a-key: EIP-712 digest and signature',
      chainId: c.chainId,
      verifyingContract: VERIFYING_CONTRACT,
      account: c.account,
      hyperAddress: signer.address,
      nonce: Number(c.nonce),
      digest,
      signature,
    });
  }
  const out = resolve(import.meta.dir, '../../contracts/test/fixtures/link-sig-vector.json');
  mkdirSync(dirname(out), { recursive: true });
  const lines = vectors.map((v) => `    ${JSON.stringify(v)}`).join(',\n');
  writeFileSync(out, `{\n  "vectors": [\n${lines}\n  ]\n}\n`);
  console.log(`wrote ${vectors.length} vectors to ${out}`);
}

await main();
