/**
 * Todo 20a: fork-only verifying-paymaster signer in front of the local Alto bundler. It answers Pimlico's
 * `pm_sponsorUserOperation(userOp, entryPoint)` by signing for the eth-infinitism v0.7 VerifyingPaymaster that
 * ForkDeploy deployed (signer = anvil account 8), and forwards every other method to Alto unchanged.
 * Refuses to start unless HYVRA_ENV=fork and the fork answers chain id 31337.
 *   HYVRA_ENV=fork bun run scripts/fork/sponsor-proxy.ts   (ports from scripts/fork/ports.env; up.sh starts it)
 * paymasterData = abi.encode(uint48 validUntil, uint48 validAfter) ++ 65-byte signature of
 * toEthSignedMessageHash(getHash(op, validUntil, validAfter)); validUntil = fork time + SPONSOR_VALID_SEC (600).
 */
import { concat, encodeAbiParameters, type Hex, keccak256, pad, toHex } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { anvilAccounts, assertFork, ELY_CHAIN, elyUrl, env, FACTS, readRecord, rpc } from './lib';

if (process.env.HYVRA_ENV !== 'fork') throw new Error('refused: sponsor proxy runs only with HYVRA_ENV=fork');
const ely = elyUrl();
await assertFork(ely, ELY_CHAIN);
const alto = `http://127.0.0.1:${env('BUNDLER')}`;
const paymaster = readRecord().forkVerifyingPaymaster;
if (!paymaster) throw new Error('no forkVerifyingPaymaster in the fork deployment record (run ForkDeploy)');
const signer = privateKeyToAccount((anvilAccounts()[8] as { key: Hex }).key);
const VALID_SEC = Number(process.env.SPONSOR_VALID_SEC ?? '600');
const PM_VERIFICATION_GAS = 100_000n;
const PM_POSTOP_GAS = 0n;
/** Test switch: POST /__mock/decline {"n": 3} makes the next n sponsor requests decline (budget-exhausted shape). */
let declineNext = 0;
let signed = 0;

type RpcOp = Record<string, Hex | undefined>;
const big = (v: Hex | undefined) => BigInt(v ?? '0x0');
const u128 = (v: bigint) => pad(toHex(v), { size: 16 });

async function signFor(op: RpcOp, validUntil: number) {
  const validAfter = 0;
  const initCode = op.factory && op.factory !== '0x' ? concat([op.factory, op.factoryData ?? '0x']) : '0x';
  const accountGasLimits = concat([u128(big(op.verificationGasLimit)), u128(big(op.callGasLimit))]);
  const gasFees = concat([u128(big(op.maxPriorityFeePerGas)), u128(big(op.maxFeePerGas))]);
  const pmGas = BigInt(concat([u128(PM_VERIFICATION_GAS), u128(PM_POSTOP_GAS)]));
  const hash = keccak256(
    encodeAbiParameters(
      [
        { type: 'address' },
        { type: 'uint256' },
        { type: 'bytes32' },
        { type: 'bytes32' },
        { type: 'bytes32' },
        { type: 'uint256' },
        { type: 'uint256' },
        { type: 'bytes32' },
        { type: 'uint256' },
        { type: 'address' },
        { type: 'uint48' },
        { type: 'uint48' },
      ],
      [
        op.sender as Hex,
        big(op.nonce),
        keccak256(initCode),
        keccak256(op.callData ?? '0x'),
        accountGasLimits,
        pmGas,
        big(op.preVerificationGas),
        gasFees,
        BigInt(ELY_CHAIN),
        paymaster as Hex,
        validUntil,
        validAfter,
      ],
    ),
  );
  const signature = await signer.signMessage({ message: { raw: hash } });
  signed++;
  return {
    paymaster,
    paymasterData: concat([
      encodeAbiParameters([{ type: 'uint48' }, { type: 'uint48' }], [validUntil, validAfter]),
      signature,
    ]),
    paymasterVerificationGasLimit: toHex(PM_VERIFICATION_GAS),
    paymasterPostOpGasLimit: toHex(PM_POSTOP_GAS),
  };
}

/**
 * Todo 20b: like Pimlico, an op sent without gas limits (the auto-reload session op, sessionOp.ts) is estimated here
 * with the paymaster attached (the policy refuses an op without its paymaster even in simulation), then signed with
 * the estimated limits, which are returned with the paymaster fields. An op that already carries limits (the passkey
 * path, service.prepareUserOp) is signed as sent, unchanged from 20a.
 */
async function sponsor(op: RpcOp, entryPoint: string) {
  if (entryPoint.toLowerCase() !== FACTS.entryPoint.toLowerCase()) throw new Error('unknown entry point');
  const block = await rpc<{ timestamp: Hex }>(ely, 'eth_getBlockByNumber', ['latest', false]);
  const validUntil = Number(BigInt(block.timestamp)) + VALID_SEC;
  if (big(op.callGasLimit) !== 0n && big(op.verificationGasLimit) !== 0n) return signFor(op, validUntil);
  // a well-formed paymaster signature over the unestimated op: it fails verification (SIG_VALIDATION_FAILED, no revert)
  const draft = { ...op, ...(await signFor(op, validUntil)) };
  const g = await rpc<Record<string, Hex>>(alto, 'eth_estimateUserOperationGas', [draft, entryPoint], 1);
  const est: RpcOp = {
    ...op,
    callGasLimit: g.callGasLimit,
    verificationGasLimit: g.verificationGasLimit,
    preVerificationGas: g.preVerificationGas,
  };
  return {
    ...(await signFor(est, validUntil)),
    callGasLimit: est.callGasLimit,
    verificationGasLimit: est.verificationGasLimit,
    preVerificationGas: est.preVerificationGas,
  };
}

/**
 * Todo 23 R10: the static withdraw page calls the bundler and the sponsor straight from the browser (the API is
 * stopped), as it calls the public bundler on mainnet; the hosted bundler answers CORS, so this stand-in does too.
 */
const CORS = {
  'access-control-allow-origin': '*',
  'access-control-allow-methods': 'POST, OPTIONS',
  'access-control-allow-headers': 'content-type',
};

const server = Bun.serve({
  hostname: '127.0.0.1',
  port: Number(env('SPONSOR')),
  async fetch(req) {
    if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: CORS });
    const res = await handle(req);
    for (const [k, v] of Object.entries(CORS)) res.headers.set(k, v);
    return res;
  },
});

async function handle(req: Request): Promise<Response> {
  const url = new URL(req.url);
  if (url.pathname === '/__mock/decline' && req.method === 'POST') {
    declineNext = Number(((await req.json()) as { n?: number }).n ?? 1);
    return Response.json({ declineNext });
  }
  if (url.pathname === '/__mock/state') return Response.json({ paymaster, signed, declineNext });
  const body = (await req.json()) as { id: unknown; method: string; params: unknown[] };
  if (body.method === 'pm_sponsorUserOperation') {
    if (declineNext > 0) {
      declineNext--;
      return Response.json({
        jsonrpc: '2.0',
        id: body.id,
        error: { code: -32603, message: 'sponsor declined' },
      });
    }
    try {
      const result = await sponsor(body.params[0] as RpcOp, String(body.params[1]));
      return Response.json({ jsonrpc: '2.0', id: body.id, result });
    } catch (err) {
      console.error('sponsor refused:', (err as Error).message);
      return Response.json({
        jsonrpc: '2.0',
        id: body.id,
        error: { code: -32602, message: (err as Error).message },
      });
    }
  }
  const res = await fetch(alto, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  return new Response(await res.text(), {
    status: res.status,
    headers: { 'content-type': 'application/json' },
  });
}
console.log(
  `sponsor proxy on ${server.port}: paymaster ${paymaster}, signer ${signer.address}, upstream ${alto}`,
);
