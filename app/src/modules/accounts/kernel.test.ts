import { describe, expect, test } from 'bun:test';
import { createPublicClient, decodeFunctionData, encodeFunctionData, http, toHex } from 'viem';
import {
  accountInitData,
  authenticatorIdHash,
  initCode,
  KERNEL_FACTORY,
  kernelAccountAbi,
  kernelFactoryAbi,
  predictAddress,
} from './kernel';
import { softAuthenticator } from './testkit';

const VALIDATOR = '0x7ab16Ff354AcB328452F1D445b3Ddee9a91e9e69' as const;
const fork = process.env.ELYSIUM_RPC_URL;

const credOf = (a: ReturnType<typeof softAuthenticator>) => ({
  credentialId: a.credentialId,
  pubX: a.pubX,
  pubY: a.pubY,
  rpId: 'localhost',
});

describe('kernel', () => {
  test('init data: root validator 0x01||validator, no hook, (x, y, keccak(credentialId))', () => {
    const cred = credOf(softAuthenticator());
    const d = decodeFunctionData({ abi: kernelAccountAbi, data: accountInitData(cred, VALIDATOR) });
    expect(d.functionName).toBe('initialize');
    const [root, hook, vdata, hookData, cfg] = d.args as readonly [
      string,
      string,
      string,
      string,
      readonly string[],
    ];
    expect(root.toLowerCase()).toBe(`0x01${VALIDATOR.slice(2).toLowerCase()}`);
    expect(hook).toBe('0x0000000000000000000000000000000000000000');
    expect(vdata.toLowerCase()).toContain(cred.pubX.slice(2).toLowerCase());
    expect(vdata.toLowerCase()).toContain(authenticatorIdHash(cred.credentialId).slice(2));
    expect(hookData).toBe('0x');
    expect(cfg).toEqual([]);
    const ic = initCode(cred, 0n, VALIDATOR);
    expect(ic.factory).toBe(KERNEL_FACTORY);
    expect(decodeFunctionData({ abi: kernelFactoryAbi, data: ic.factoryData }).functionName).toBe(
      'createAccount',
    );
  });

  test('predictAddress asks the factory (getAddress with salt as bytes32)', async () => {
    const cred = credOf(softAuthenticator());
    const seen: unknown[] = [];
    const client = {
      readContract: async (args: unknown) => {
        seen.push(args);
        return '0x1111111111111111111111111111111111111111';
      },
    } as never;
    expect(await predictAddress(client, cred, 7n, VALIDATOR)).toBe(
      '0x1111111111111111111111111111111111111111',
    );
    const a = seen[0] as { address: string; functionName: string; args: [string, string] };
    expect(a.address).toBe(KERNEL_FACTORY);
    expect(a.functionName).toBe('getAddress');
    expect(a.args[1]).toBe(toHex(7n, { size: 32 }));
    await expect(predictAddress(client, cred, -1n, VALIDATOR)).rejects.toThrow();
  });

  test.skipIf(!fork)('predictAddress matches factory eth_call', async () => {
    const client = createPublicClient({ transport: http(fork) });
    const cred = credOf(softAuthenticator());
    for (const salt of [0n, 1n, 2n ** 200n]) {
      const viaHelper = await predictAddress(client, cred, salt, VALIDATOR);
      const raw = await client.call({
        to: KERNEL_FACTORY,
        data: encodeFunctionData({
          abi: kernelFactoryAbi,
          functionName: 'getAddress',
          args: [accountInitData(cred, VALIDATOR), toHex(salt, { size: 32 })],
        }),
      });
      expect(`0x${raw.data?.slice(26)}`.toLowerCase()).toBe(viaHelper.toLowerCase());
    }
  });
});
