import { randomUUID } from 'node:crypto';
import { type Address, concat, encodeFunctionData, getAddress, type Hex, numberToHex } from 'viem';
import { entryPoint07Abi } from 'viem/account-abstraction';
import type { PrivateKeyAccount } from 'viem/accounts';
import { config, secrets } from '../../config';
import { logger } from '../../lib/logger';
import { publicClient } from '../../lib/viem';
import { reloadEscrowAbi } from '../../shared/abi';
import { redactUrl } from '../accounts/bundler';
import { ENTRYPOINT } from '../accounts/kernel';
import { currentBundler, PAYMASTER_GAS_ALLOWANCE } from '../accounts/service';
import { attachUserOpHash, hypePrice, priceFresh, releaseSponsor, reserveSponsor } from '../accounts/sponsor';
import { encodeExecute, toRpcUserOp, type UnsignedUserOp, userOpHash } from '../accounts/userop';
import { PERMISSION_NONCE_KEY } from './install';

/**
 * The keeper's session-key UserOp: `Kernel.execute(single, escrow ‖ 0 ‖ open(cardRef, amount, orderRef))` under the
 * permission nonce key, signed by the session key. Signature layout (Kernel permission validation, see
 * contracts/test/integration/AutoReloadKernel.t.sol): policy slice [index 0, uint64 length 4, uint32 day] then the
 * signer slice [0xff, 65-byte ECDSA over the userOpHash]. Always sponsored (R10): no paymaster means no op.
 */

export function openCallData(escrow: Address, cardRef: Hex, amount: bigint, orderRef: Hex): Hex {
  return encodeExecute([
    {
      to: escrow,
      value: 0n,
      data: encodeFunctionData({
        abi: reloadEscrowAbi,
        functionName: 'open',
        args: [cardRef, amount, orderRef],
      }),
    },
  ]);
}

export function sessionSignature(day: number, ecdsa: Hex): Hex {
  return concat(['0x00', numberToHex(4n, { size: 8 }), numberToHex(day, { size: 4 }), '0xff', ecdsa]);
}

type RpcFn = (method: string, params: unknown[]) => Promise<unknown>;

function bundlerUrl(): string {
  return config.BUNDLER_MODE === 'pimlico'
    ? `https://api.pimlico.io/v2/${config.CHAIN_ID}/rpc?apikey=${secrets.PIMLICO_API_KEY}`
    : config.ALTO_URL;
}

const defaultRpc: RpcFn = async (method, params) => {
  const url = bundlerUrl();
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
    signal: AbortSignal.timeout(10_000),
  });
  const j = (await res.json()) as { result?: unknown; error?: { message?: string } };
  if (j.error) throw new Error(redactUrl(String(j.error.message ?? 'bundler error')));
  return j.result;
};

export const sessionOpDeps = {
  rpc: defaultRpc,
  client: () =>
    publicClient as Pick<typeof publicClient, 'readContract' | 'estimateFeesPerGas' | 'getChainId'>,
  bundler: () => currentBundler(),
  /** Test hook only (the fork has no paymaster): false lets an unsponsored session op through. */
  requireSponsor: true,
  paymaster: (): string => config.AUTORELOAD_PAYMASTER_ADDRESS,
};

const big = (v: unknown): bigint => (typeof v === 'string' || typeof v === 'number' ? BigInt(v) : 0n);

export type SendResult =
  | { status: 'sent'; opHash: Hex; prepId: string }
  | { status: 'no_budget'; reason: string }
  | { status: 'refused'; reason: string };

export type SessionOpenInput = {
  accountId: string;
  sender: Address;
  key: PrivateKeyAccount;
  escrow: Address;
  cardRef: Hex;
  amount: bigint;
  orderRef: Hex;
  day: number;
  now: Date;
};

/** Builds, sponsors, signs and sends one session-key `open`. Never sends an unsponsored op (R10). */
export function sendSessionOpen(input: SessionOpenInput): Promise<SendResult> {
  return sendSessionOp({
    ...input,
    callData: openCallData(input.escrow, input.cardRef, input.amount, input.orderRef),
  });
}

/** Any session-key op (the keeper only ever sends `open`; the fork test sends the calls the policy must refuse). */
export async function sendSessionOp(input: {
  accountId: string;
  sender: Address;
  key: PrivateKeyAccount;
  callData: Hex;
  day: number;
  now: Date;
}): Promise<SendResult> {
  const client = sessionOpDeps.client();
  const [nonce, fees, chainId] = await Promise.all([
    client.readContract({
      address: ENTRYPOINT,
      abi: entryPoint07Abi,
      functionName: 'getNonce',
      args: [input.sender, PERMISSION_NONCE_KEY],
    }),
    client.estimateFeesPerGas(),
    client.getChainId(),
  ]);
  // A real signature from the session key over a zero hash: well formed, fails verification (gas estimation stub).
  const stub = sessionSignature(input.day, await input.key.sign({ hash: `0x${'00'.repeat(32)}` }));
  let op: UnsignedUserOp = {
    sender: input.sender,
    nonce,
    callData: input.callData,
    callGasLimit: 0n,
    verificationGasLimit: 0n,
    preVerificationGas: 0n,
    maxFeePerGas: fees.maxFeePerGas,
    maxPriorityFeePerGas: fees.maxPriorityFeePerGas,
  };
  try {
    const g = (await sessionOpDeps.rpc('eth_estimateUserOperationGas', [
      toRpcUserOp({ ...op, signature: stub }),
      ENTRYPOINT,
    ])) as Record<string, string>;
    op = {
      ...op,
      callGasLimit: big(g.callGasLimit),
      verificationGasLimit: big(g.verificationGasLimit),
      preVerificationGas: big(g.preVerificationGas),
    };
  } catch (err) {
    return { status: 'refused', reason: `estimate: ${(err as Error).message}` };
  }

  const prepId = randomUUID();
  let sponsored = false;
  const price = hypePrice(input.now);
  if (priceFresh(price.at, input.now)) {
    const maxCost =
      (op.callGasLimit + op.verificationGasLimit + op.preVerificationGas + PAYMASTER_GAS_ALLOWANCE) *
      op.maxFeePerGas;
    const r = await reserveSponsor({
      prepId,
      accountId: input.accountId,
      purpose: 'reload',
      estimatedCostWei: maxCost,
      hypeUsdMicros: price.usdMicros,
      now: input.now,
    });
    if (r.ok) {
      try {
        const pm = (await sessionOpDeps.rpc('pm_sponsorUserOperation', [
          toRpcUserOp({ ...op, signature: stub }),
          ENTRYPOINT,
        ])) as Record<string, string> | null;
        const want = sessionOpDeps.paymaster();
        if (!pm?.paymaster || (want && getAddress(pm.paymaster) !== getAddress(want)))
          throw new Error('paymaster missing or not the policy paymaster');
        op = {
          ...op,
          paymaster: getAddress(pm.paymaster),
          paymasterData: (pm.paymasterData ?? '0x') as Hex,
          paymasterVerificationGasLimit: big(pm.paymasterVerificationGasLimit),
          paymasterPostOpGasLimit: big(pm.paymasterPostOpGasLimit),
          ...(pm.callGasLimit ? { callGasLimit: big(pm.callGasLimit) } : {}),
          ...(pm.verificationGasLimit ? { verificationGasLimit: big(pm.verificationGasLimit) } : {}),
          ...(pm.preVerificationGas ? { preVerificationGas: big(pm.preVerificationGas) } : {}),
        };
        sponsored = true;
      } catch (err) {
        await releaseSponsor(prepId);
        logger.warn({ err: (err as Error).message }, 'autoreload: sponsor declined');
      }
    }
  }
  if (!sponsored && sessionOpDeps.requireSponsor) return { status: 'no_budget', reason: 'sponsor' };

  const hash = userOpHash(op, chainId);
  const signature = sessionSignature(input.day, await input.key.sign({ hash }));
  try {
    await sessionOpDeps.bundler().send({ ...op, signature });
  } catch (err) {
    if (sponsored) await releaseSponsor(prepId);
    return { status: 'refused', reason: `send: ${(err as Error).message}` };
  }
  if (sponsored) await attachUserOpHash(prepId, hash);
  return { status: 'sent', opHash: hash, prepId };
}
