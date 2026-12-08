import { type Address, decodeFunctionData, getAddress, type Hex, isAddressEqual, parseAbi } from 'viem';
import { AppError } from '../../lib/errors';

/**
 * KyberSwap aggregator on Elysium (docs chain-facts "KyberSwap on Elysium" and F15): free public API, no key, chain
 * slug `elysium`, router 0x6131...37b5. A quote is only ever an input: the swap's floor is the TWAP minOut (guard.ts)
 * and `assertBuildSafe` decodes the built calldata before anything is signed.
 */
export const KYBER_ROUTER: Address = '0x6131B5fae19EA4f9D964eAc0408E4408b66337b5';
export const KYBER_BASE = 'https://aggregator-api.kyberswap.com/elysium/api/v1';
const HEADERS = { 'x-client-id': 'hyvra', accept: 'application/json' } as const;
const TIMEOUT_MS = 10_000;

export type RouteSummary = {
  tokenIn: string;
  amountIn: string;
  tokenOut: string;
  amountOut: string;
  routerAddress?: string;
  route?: Array<Array<{ pool: string; exchange?: string }>>;
  [k: string]: unknown;
};
export type BuiltTx = { to: Address; data: Hex; value: bigint };

/** Swappable for tests (the HTTP API is mocked; one fork test calls it live). */
export const kyberDeps = {
  fetch: (url: string, init?: RequestInit): Promise<Response> =>
    fetch(url, { ...init, signal: AbortSignal.timeout(TIMEOUT_MS) }).catch((err: unknown) => {
      throw new AppError('UPSTREAM_UNAVAILABLE', `kyber: unreachable (${(err as Error).message})`);
    }),
  nowSec: () => Math.floor(Date.now() / 1000),
};

async function json(
  res: Response,
): Promise<{ code?: number; message?: string; data?: Record<string, unknown> }> {
  if (!res.ok) throw new AppError('UPSTREAM_UNAVAILABLE', `kyber http ${res.status}`);
  return (await res.json()) as { code?: number; message?: string; data?: Record<string, unknown> };
}

/** GET /routes. The answer must echo our tokenIn, tokenOut and amountIn and name the verified router. */
export async function kyberRoute(
  tokenIn: Address,
  tokenOut: Address,
  amountIn: bigint,
): Promise<RouteSummary> {
  if (amountIn <= 0n) throw new AppError('VALIDATION', 'amountIn must be positive');
  const q = new URLSearchParams({ tokenIn, tokenOut, amountIn: amountIn.toString() });
  const body = await json(await kyberDeps.fetch(`${KYBER_BASE}/routes?${q}`, { headers: HEADERS }));
  const d = body.data as { routeSummary?: RouteSummary; routerAddress?: string } | undefined;
  const s = d?.routeSummary;
  if (!s || typeof s.amountOut !== 'string') throw new AppError('UPSTREAM_UNAVAILABLE', 'kyber: no route');
  const router = d?.routerAddress ?? s.routerAddress;
  if (
    !isAddressEqual(s.tokenIn as Address, tokenIn) ||
    !isAddressEqual(s.tokenOut as Address, tokenOut) ||
    BigInt(s.amountIn) !== amountIn ||
    !router ||
    !isAddressEqual(router as Address, KYBER_ROUTER)
  )
    throw new AppError('UPSTREAM_UNAVAILABLE', 'kyber: route does not match the request');
  return s;
}

export const QUOTE_BELOW_FLOOR = 'quote below the TWAP floor';

/**
 * Spec 6.2 safety table: "Kyber API down" and a quote under our TWAP floor act like a guard fail (wait, retry, then
 * USDC after the window). An unsafe build is NOT in this set: it fails loudly.
 */
export function isQuoteUnavailable(err: unknown): boolean {
  if (!(err instanceof AppError)) return false;
  return (
    (err.code === 'UPSTREAM_UNAVAILABLE' && err.message.startsWith('kyber')) ||
    err.message === QUOTE_BELOW_FLOOR
  );
}

/** Slippage in bps such that Kyber's minReturn = amountOut * (10000 - bps) / 10000 stays at or above `minOut`. */
export function slippageFor(amountOut: bigint, minOut: bigint): number {
  if (amountOut < minOut || amountOut <= 0n) throw new AppError('CHAIN_STATE', QUOTE_BELOW_FLOOR);
  const bps = ((amountOut - minOut) * 10_000n) / amountOut;
  return Number(bps > 5000n ? 5000n : bps);
}

/** POST /route/build with a 300 s deadline. The caller must run `assertBuildSafe` on the result. */
export async function kyberBuild(
  summary: RouteSummary,
  sender: Address,
  recipient: Address,
  minOut: bigint,
  deadlineSec: 300 = 300,
): Promise<BuiltTx> {
  const res = await kyberDeps.fetch(`${KYBER_BASE}/route/build`, {
    method: 'POST',
    headers: { ...HEADERS, 'content-type': 'application/json' },
    body: JSON.stringify({
      routeSummary: summary,
      sender,
      recipient,
      slippageTolerance: slippageFor(BigInt(summary.amountOut), minOut),
      deadline: kyberDeps.nowSec() + deadlineSec,
      source: 'hyvra',
    }),
  });
  const d = (await json(res)).data as
    | { routerAddress?: string; data?: string; transactionValue?: string }
    | undefined;
  if (!d?.routerAddress || !d.data) throw new AppError('UPSTREAM_UNAVAILABLE', 'kyber: build failed');
  return {
    to: getAddress(d.routerAddress),
    data: d.data as Hex,
    value: BigInt(d.transactionValue ?? '0'),
  };
}

export const kyberRouterAbi = parseAbi([
  'struct SwapDescriptionV2 { address srcToken; address dstToken; address[] srcReceivers; uint256[] srcAmounts; address[] feeReceivers; uint256[] feeAmounts; address dstReceiver; uint256 amount; uint256 minReturnAmount; uint256 flags; bytes permit; }',
  'struct SwapExecutionParams { address callTarget; address approveTarget; bytes targetData; SwapDescriptionV2 desc; bytes clientData; }',
  'function swap(SwapExecutionParams execution) payable returns (uint256 returnAmount, uint256 gasUsed)',
]);

export type BuildExpect = {
  router: Address;
  recipient: Address;
  tokenIn: Address;
  amountIn: bigint;
  minOut: bigint;
  tokenOut?: Address;
};

/**
 * R4: refuse unless the call goes to the verified router, is `swap(...)`, pays `recipient`, spends exactly
 * `tokenIn`/`amountIn`, carries no fee receivers, enforces a minReturn at or above ours, and sends no native value
 * for an ERC-20 input. The router itself checks `dstReceiver`'s balance rose by minReturn, so this is the floor.
 */
export function assertBuildSafe(b: BuiltTx, expect: BuildExpect): void {
  const refuse = (why: string): never => {
    throw new AppError('CHAIN_STATE', `unsafe kyber build: ${why}`);
  };
  if (!isAddressEqual(b.to, expect.router)) refuse('router');
  let args: readonly unknown[];
  try {
    const dec = decodeFunctionData({ abi: kyberRouterAbi, data: b.data });
    if (dec.functionName !== 'swap') refuse('function');
    args = dec.args as readonly unknown[];
  } catch (err) {
    if (err instanceof AppError) throw err;
    refuse('calldata');
    return;
  }
  const desc = (args[0] as { desc: Record<string, unknown> }).desc as {
    srcToken: Address;
    dstToken: Address;
    feeReceivers: readonly Address[];
    feeAmounts: readonly bigint[];
    dstReceiver: Address;
    amount: bigint;
    minReturnAmount: bigint;
  };
  if (!isAddressEqual(desc.dstReceiver, expect.recipient)) refuse('recipient');
  if (!isAddressEqual(desc.srcToken, expect.tokenIn)) refuse('tokenIn');
  if (desc.amount !== expect.amountIn) refuse('amountIn');
  if (expect.tokenOut && !isAddressEqual(desc.dstToken, expect.tokenOut)) refuse('tokenOut');
  if (desc.feeReceivers.length > 0 || desc.feeAmounts.some((f) => f > 0n)) refuse('fee');
  if (desc.minReturnAmount < expect.minOut) refuse('minOut');
  if (b.value !== 0n) refuse('value');
}
