import { randomUUID } from 'node:crypto';
import { type Address, concat, encodeFunctionData, getAddress, type Hex, numberToHex } from 'viem';
import { entryPoint07Abi } from 'viem/account-abstraction';
import type { PrivateKeyAccount } from 'viem/accounts';
import { config, secrets } from '../../config';
import { logger } from '../../lib/logger';
import { publicClient } from '../../lib/viem';
import { reloadEscrowAbi } from '../../shared/abi';
import { redactUrl } from '../accounts/bundler';
import { opGasRefusal } from '../accounts/callPolicy';
import { ENTRYPOINT } from '../accounts/kernel';
import { currentBundler, PAYMASTER_GAS_ALLOWANCE, pimlicoUrl } from '../accounts/service';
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

/** BACKLOG 76: the same Pimlico URL as the API (PIMLICO_BASE_URL, default the real host), so the fork's sponsor proxy works. */
export function bundlerUrl(
  c: Pick<typeof config, 'BUNDLER_MODE' | 'PIMLICO_BASE_URL' | 'CHAIN_ID' | 'ALTO_URL'> = config,
  apiKey: string = secrets.PIMLICO_API_KEY,
): string {
  return c.BUNDLER_MODE === 'pimlico' ? pimlicoUrl(c.PIMLICO_BASE_URL, c.CHAIN_ID, apiKey) : c.ALTO_URL;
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
  /** Test hook only: false lets an unsponsored session op through (the policy must then refuse it on chain). */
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
  // ind1-M2: the policy fails validation (Kernel PolicyFailed) for an op without its configured paymaster, even in
  // simulation, so the gas is estimated by the sponsor with its paymaster attached (pm_sponsorUserOperation returns
  // the gas limits), never by a bare eth_estimateUserOperationGas first. A sponsor that reverts in simulation means
  // the policy or the escrow refused the op ('refused'); a sponsor that declines, a wrong paymaster or no budget
  // means 'no_budget'.
  const prepId = randomUUID();
  let sponsored = false;
  const price = hypePrice(input.now);
  if (priceFresh(price.at, input.now)) {
    let pm: Record<string, string> | null;
    try {
      pm = (await sessionOpDeps.rpc('pm_sponsorUserOperation', [
        toRpcUserOp({ ...op, signature: stub }),
        ENTRYPOINT,
      ])) as Record<string, string> | null;
    } catch (err) {
      return { status: 'refused', reason: `estimate: ${(err as Error).message}` };
    }
    const want = sessionOpDeps.paymaster();
    if (!pm?.paymaster || (want && getAddress(pm.paymaster) !== getAddress(want)))
      logger.warn('autoreload: sponsor declined (paymaster missing or not the policy paymaster)');
    else if (!pm.callGasLimit || !pm.verificationGasLimit || !pm.preVerificationGas)
      logger.warn('autoreload: sponsor declined (no gas limits)');
    else {
      const candidate: UnsignedUserOp = {
        ...op,
        callGasLimit: big(pm.callGasLimit),
        verificationGasLimit: big(pm.verificationGasLimit),
        preVerificationGas: big(pm.preVerificationGas),
        paymaster: getAddress(pm.paymaster),
        paymasterData: (pm.paymasterData ?? '0x') as Hex,
        paymasterVerificationGasLimit: big(pm.paymasterVerificationGasLimit),
        paymasterPostOpGasLimit: big(pm.paymasterPostOpGasLimit),
      };
      const maxCost =
        (candidate.callGasLimit +
          candidate.verificationGasLimit +
          candidate.preVerificationGas +
          PAYMASTER_GAS_ALLOWANCE) *
        candidate.maxFeePerGas;
      // SR-M1: the same per-op gas cap as account.prepare (the on-chain policy already limits the call shape)
      const r = opGasRefusal(candidate, PAYMASTER_GAS_ALLOWANCE)
        ? { ok: false as const }
        : await reserveSponsor({
            prepId,
            accountId: input.accountId,
            purpose: 'reload',
            estimatedCostWei: maxCost,
            hypeUsdMicros: price.usdMicros,
            now: input.now,
          });
      if (r.ok) {
        op = candidate;
        sponsored = true;
      }
    }
  }
  if (!sponsored) {
    if (sessionOpDeps.requireSponsor) return { status: 'no_budget', reason: 'sponsor' };
    // test hook only: an unsponsored op (the policy refuses it on chain)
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
  }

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
