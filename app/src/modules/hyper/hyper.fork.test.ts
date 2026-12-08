// R2 on anvil: the HyperAddressRegistry forge artifact (todo 05, 6 h change delay) with this module's EIP-712
// challenge, off-chain check and calldata. The account is a fresh EOA calling the registry directly (the passkey
// UserOp path is covered by todo 09's fork tests). Works on a plain anvil or an Elysium fork; skips without
// ELYSIUM_RPC_URL.
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import {
  type Address,
  createPublicClient,
  createWalletClient,
  type Hex,
  http,
  type PublicClient,
  toHex,
} from 'viem';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { hyperAddressRegistryAbi } from '../../shared/abi';
import type { UnsignedUserOp } from '../accounts/userop';
import { buildLink, buildUnlink, linkChallenge, linkDeps, linkState } from './link';

const url = process.env.ELYSIUM_RPC_URL;
const contractsDir = new URL('../../../../contracts/', import.meta.url).pathname;
const DELAY = 6 * 3600;
const saved = { ...linkDeps };

const rpc = async (method: string, params: unknown[]) => {
  const r = await fetch(url as string, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
  });
  const j = (await r.json()) as { result?: unknown; error?: { message: string } };
  if (j.error) throw new Error(j.error.message);
  return j.result;
};

describe.skipIf(!url)('hyper link on anvil', () => {
  let client: PublicClient;
  let registry: Address;
  const account = privateKeyToAccount(generatePrivateKey());
  const keyA = privateKeyToAccount(generatePrivateKey());
  const keyB = privateKeyToAccount(generatePrivateKey());
  let calls: Array<{ to: Address; data: Hex }> = [];

  /** What account.submit would execute: the prepared call, from the account. */
  async function exec(): Promise<void> {
    const w = createWalletClient({ account, transport: http(url) });
    for (const c of calls) {
      const hash = await w.sendTransaction({ to: c.to, data: c.data, chain: null });
      const rc = await client.waitForTransactionReceipt({ hash });
      expect(rc.status).toBe('success');
    }
    calls = [];
  }
  async function link(key: ReturnType<typeof privateKeyToAccount>): Promise<void> {
    const { typedData } = await linkChallenge('acct', key.address);
    await buildLink('acct', key.address, await key.signTypedData(typedData));
    await exec();
  }

  beforeAll(async () => {
    client = createPublicClient({ transport: http(url), pollingInterval: 100 }) as PublicClient;
    await rpc('anvil_setBalance', [account.address, toHex(10n ** 21n)]);
    const p = `${contractsDir}out/HyperAddressRegistry.sol/HyperAddressRegistry.json`;
    if (!existsSync(p)) spawnSync('forge', ['build'], { cwd: contractsDir, stdio: 'ignore' });
    const art = JSON.parse(readFileSync(p, 'utf8'));
    const w = createWalletClient({ account, transport: http(url) });
    const hash = await w.deployContract({
      abi: hyperAddressRegistryAbi,
      bytecode: art.bytecode.object as Hex,
      args: [BigInt(DELAY)],
      chain: null,
    } as never);
    registry = (await client.waitForTransactionReceipt({ hash })).contractAddress as Address;
    const chainId = await client.getChainId();
    Object.assign(linkDeps, {
      client: () => client,
      registry: () => registry,
      chainId: () => chainId,
      accountAddress: async () => account.address,
      prepare: async (_id: string, c: Array<{ to: Address; data: Hex }>) => {
        calls.push(...c);
        return {
          id: 'p',
          userOp: {} as UnsignedUserOp,
          hash: '0x00' as Hex,
          challenge: '',
          sponsored: false,
        };
      },
    });
  });
  afterAll(() => Object.assign(linkDeps, saved));

  test('link, change delay, instant unlink', async () => {
    // first link is immediate (domain and nonce read from the deployed registry)
    await link(keyA);
    expect(await linkState('acct')).toEqual({
      address: keyA.address,
      pending: null,
      pendingUntil: null,
      verified: true,
    });

    // a sig from another key is refused before any call is built
    const { typedData } = await linkChallenge('acct', keyB.address);
    await expect(buildLink('acct', keyB.address, await keyA.signTypedData(typedData))).rejects.toThrow();
    expect(calls.length).toBe(0);

    // change to B: pending for the 6 h delay, A stays current (delivery pays USDC meanwhile)
    await link(keyB);
    const now = Number((await client.getBlock()).timestamp);
    let s = await linkState('acct');
    expect(s.address).toBe(keyA.address);
    expect(s.pending).toBe(keyB.address);
    expect(Math.abs((s.pendingUntil?.getTime() ?? 0) / 1000 - (now + DELAY))).toBeLessThanOrEqual(2);

    // unlink is immediate and clears the pending change
    await buildUnlink('acct');
    await exec();
    expect(await linkState('acct')).toEqual({
      address: null,
      pending: null,
      pendingUntil: null,
      verified: false,
    });

    // relink after an unlink waits the delay too (audit M1), then confirms
    await link(keyA);
    s = await linkState('acct');
    expect(s.address).toBeNull();
    expect(s.pending).toBe(keyA.address);
    await rpc('evm_increaseTime', [DELAY + 1]);
    await rpc('evm_mine', []);
    const w = createWalletClient({ account, transport: http(url) });
    const hash = await w.writeContract({
      address: registry,
      abi: hyperAddressRegistryAbi,
      functionName: 'confirmChange',
      args: [account.address],
      chain: null,
    } as never);
    expect((await client.waitForTransactionReceipt({ hash })).status).toBe('success');
    expect(await linkState('acct')).toEqual({
      address: keyA.address,
      pending: null,
      pendingUntil: null,
      verified: true,
    });
  });
});
