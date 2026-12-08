import { expect, test } from 'bun:test';
import { createPublicClient, http } from 'viem';
import { entryPoint07Abi, toPackedUserOperation } from 'viem/account-abstraction';
import { ENTRYPOINT } from './kernel';
import { userOpHash } from './userop';

const fork = process.env.ELYSIUM_RPC_URL;

test.skipIf(!fork)('hash matches entrypoint', async () => {
  const client = createPublicClient({ transport: http(fork) });
  const chainId = await client.getChainId();
  const ops = [
    {
      sender: '0x00000000000000000000000000000000000000aa',
      nonce: 0n,
      callData: '0x',
      callGasLimit: 100000n,
      verificationGasLimit: 500000n,
      preVerificationGas: 50000n,
      maxFeePerGas: 1_000_000_000n,
      maxPriorityFeePerGas: 1n,
    },
    {
      sender: '0x00000000000000000000000000000000000000bb',
      nonce: 7n << 64n,
      factory: '0x2577507b78c2008Ff367261CB6285d44ba5eF2E9',
      factoryData: '0xdeadbeef',
      callData: '0x1234',
      callGasLimit: 1n,
      verificationGasLimit: 2n,
      preVerificationGas: 3n,
      maxFeePerGas: 4n,
      maxPriorityFeePerGas: 5n,
      paymaster: '0x00000000000000000000000000000000000000cc',
      paymasterVerificationGasLimit: 6n,
      paymasterPostOpGasLimit: 7n,
      paymasterData: '0xff',
    },
  ] as const;
  for (const op of ops) {
    const onChain = await client.readContract({
      address: ENTRYPOINT,
      abi: entryPoint07Abi,
      functionName: 'getUserOpHash',
      args: [toPackedUserOperation({ ...op, signature: '0x' })],
    });
    expect(userOpHash(op, chainId)).toBe(onChain);
  }
});
