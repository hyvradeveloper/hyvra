import { afterAll, beforeEach, describe, expect, test } from 'bun:test';
import { type Address, decodeFunctionData, type Hex, hexToBigInt, sliceHex, toHex } from 'viem';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { hyperAddressRegistryAbi } from '../../shared/abi';
import type { UnsignedUserOp } from '../accounts/userop';
import { deliveryDeps } from './delivery';
import { buildLink, buildUnlink, HYPER_ADDRESS_SCREENED, linkChallenge, linkDeps, linkState } from './link';

const saved = { ...linkDeps };
const REG = '0x00000000000000000000000000000000000000c5' as Address;
const ACCOUNT = '0x00000000000000000000000000000000000000a9' as Address;
const hyperKey = privateKeyToAccount(generatePrivateKey());
let prepared: Array<{ to: Address; data: Hex }> = [];
let domainName = 'HyvraHyperAddressRegistry';

beforeEach(() => {
  prepared = [];
  domainName = 'HyvraHyperAddressRegistry';
  Object.assign(linkDeps, {
    registry: () => REG,
    chainId: () => 99901,
    accountAddress: async () => ACCOUNT,
    domain: async () => ({ name: domainName, version: '1', chainId: 99901, verifyingContract: REG }),
    nonce: async () => 4n,
    screen: async () => ({ ok: true }),
    linkOf: async () => ({
      current: hyperKey.address,
      pending: '0x0000000000000000000000000000000000000000',
      pendingUntil: 0n,
    }),
    prepare: async (_id: string, calls: Array<{ to: Address; data: Hex }>) => {
      prepared.push(...calls);
      return {
        id: 'prep-1',
        userOp: {} as UnsignedUserOp,
        hash: '0x01' as Hex,
        challenge: 'c',
        sponsored: true,
      };
    },
  });
});
afterAll(() => Object.assign(linkDeps, saved));

const signLink = async (signer: ReturnType<typeof privateKeyToAccount>, hyper: Address) => {
  const { typedData } = await linkChallenge('acct', hyper);
  return signer.signTypedData(typedData);
};

describe('link', () => {
  test('challenge is the registry typed data with the on-chain nonce', async () => {
    const { typedData, nonce } = await linkChallenge('acct', hyperKey.address);
    expect(nonce).toBe(4n);
    expect(typedData.domain).toEqual({
      name: 'HyvraHyperAddressRegistry',
      version: '1',
      chainId: 99901,
      verifyingContract: REG,
    });
    expect(typedData.message).toEqual({ account: ACCOUNT, hyperAddress: hyperKey.address, nonce: 4n });
  });

  test('right signer builds link(hyperAddress, sig)', async () => {
    const sig = await signLink(hyperKey, hyperKey.address);
    const r = await buildLink('acct', hyperKey.address, sig);
    expect(r.prepId).toBe('prep-1');
    expect(prepared.length).toBe(1);
    expect(prepared[0]?.to).toBe(REG);
    const d = decodeFunctionData({ abi: hyperAddressRegistryAbi, data: prepared[0]?.data as Hex });
    expect(d.functionName).toBe('link');
    expect(d.args).toEqual([hyperKey.address, sig]);
  });

  test('wrong signer refused', async () => {
    const other = privateKeyToAccount(generatePrivateKey());
    const sig = await signLink(other, hyperKey.address);
    await expect(buildLink('acct', hyperKey.address, sig)).rejects.toThrow('Sign the link with the key');
    // a valid signature over another domain (wrong chain id) is refused too
    const { typedData } = await linkChallenge('acct', hyperKey.address);
    const bad = await hyperKey.signTypedData({ ...typedData, domain: { ...typedData.domain, chainId: 1 } });
    await expect(buildLink('acct', hyperKey.address, bad)).rejects.toThrow();
    // high s (malleated) refused before recovery
    const n = BigInt(`0x${'f'.repeat(31)}e${'baaedce6af48a03bbfd25e8cd0364141'}`);
    const good = await signLink(hyperKey, hyperKey.address);
    const hi =
      `${sliceHex(good, 0, 32)}${toHex(n - hexToBigInt(sliceHex(good, 32, 64)), { size: 32 }).slice(2)}1c` as Hex;
    await expect(buildLink('acct', hyperKey.address, hi)).rejects.toThrow('canonical');
    expect(prepared.length).toBe(0);
  });

  test('domain not the registry: nothing to sign', async () => {
    domainName = 'SomethingElse';
    await expect(linkChallenge('acct', hyperKey.address)).rejects.toThrow('domain');
  });

  test('unlink builds unlink()', async () => {
    await buildUnlink('acct');
    const d = decodeFunctionData({ abi: hyperAddressRegistryAbi, data: prepared[0]?.data as Hex });
    expect(d.functionName).toBe('unlink');
  });

  test('state reads the chain', async () => {
    expect(await linkState('acct')).toEqual({
      address: hyperKey.address,
      pending: null,
      pendingUntil: null,
      verified: true,
    });
    linkDeps.linkOf = async () => ({
      current: hyperKey.address,
      pending: ACCOUNT,
      pendingUntil: 1_800_000_000n,
    });
    const s = await linkState('acct');
    expect(s.pending?.toLowerCase()).toBe(ACCOUNT);
    expect(s.pendingUntil?.getTime()).toBe(1_800_000_000_000);
  });

  test('SR-L3: a registry read failure refuses the money path (no cache); the delivery job waits', async () => {
    linkDeps.linkOf = async () => {
      throw new Error('rpc down');
    };
    await expect(linkState('acct', { cache: false })).rejects.toThrow('rpc down');
    // the HyperCore delivery reads the link this way, so its pass returns 'wait' and retries
    await expect(deliveryDeps.link('acct')).rejects.toThrow('rpc down');
  });

  test('BACKLOG 60: a screened HyperCore address is refused at challenge and link, nothing is built', async () => {
    const screened: Array<[Address, string]> = [];
    linkDeps.screen = async (a: Address, id: string) => {
      screened.push([a, id]);
      return { ok: false, reason: 'sanctioned' } as const;
    };
    const refused = async (p: Promise<unknown>) => {
      try {
        await p;
      } catch (err) {
        return err as { code: string; status: number; details: unknown };
      }
      throw new Error('expected a refusal');
    };
    const c = await refused(linkChallenge('acct', hyperKey.address));
    expect(c).toMatchObject({ code: 'FORBIDDEN', status: 403, details: { reason: HYPER_ADDRESS_SCREENED } });
    const sig = `0x${'11'.repeat(65)}` as Hex;
    const l = await refused(buildLink('acct', hyperKey.address, sig));
    expect(l).toMatchObject({ code: 'FORBIDDEN', details: { reason: HYPER_ADDRESS_SCREENED } });
    expect(prepared).toHaveLength(0);
    expect(screened[0]).toEqual([hyperKey.address, 'acct']);
  });
});
