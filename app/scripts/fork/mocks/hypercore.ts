/**
 * Todo 20a: HyperCore mock (the parts app/src/modules/hyper/hlClient.ts calls). POST /exchange records a usdSend,
 * recovering the signer from the EIP-712 `HyperliquidTransaction:UsdSend` signature (chain-facts F29) and moving
 * perp USDC between in-memory balances; the first send to a new account costs the sender 1 USDC (F30).
 * POST /info answers userRole, clearinghouseState and userNonFundingLedgerUpdates from the same state.
 * Test switches: POST /__mock/fail {n} (the next n sends answer status "err"), POST /__mock/fail5xx {n},
 * POST /__mock/credit {user, usdc} (what the Relay mock calls when a refill lands), GET /__mock/state.
 * Env: HYPERCORE_MOCK (port).
 */
import { type Hex, keccak256, recoverTypedDataAddress, toHex } from 'viem';
import { env } from '../lib';

type Ledger = {
  time: number;
  hash: Hex;
  delta: { type: 'internalTransfer'; user: string; destination: string; usdc: string; fee: string };
};
const balances = new Map<string, bigint>(); // micros
const ledger: Ledger[] = [];
let failN = 0;
let fail5xx = 0;
const FEE = 1_000_000n;

const micros = (s: string) => {
  const [w = '0', f = ''] = s.split('.');
  return BigInt(w) * 1_000_000n + BigInt(`${f}000000`.slice(0, 6));
};
const usd = (m: bigint) => `${m / 1_000_000n}.${(m % 1_000_000n).toString().padStart(6, '0')}`;
const known = (a: string) => balances.has(a) || ledger.some((l) => l.delta.destination === a);

async function exchange(b: {
  action: {
    type: string;
    hyperliquidChain: string;
    signatureChainId: Hex;
    destination: string;
    amount: string;
    time: number;
  };
  nonce: number;
  signature: { r: Hex; s: Hex; v: number };
}): Promise<Response> {
  if (fail5xx > 0) {
    fail5xx--;
    return new Response('mock 5xx', { status: 502 });
  }
  const a = b.action;
  if (a?.type !== 'usdSend') return Response.json({ status: 'err', response: 'mock supports usdSend only' });
  if (failN > 0) {
    failN--;
    return Response.json({ status: 'err', response: 'mock: forced failure' });
  }
  const from = (
    await recoverTypedDataAddress({
      domain: {
        name: 'HyperliquidSignTransaction',
        version: '1',
        chainId: Number(a.signatureChainId),
        verifyingContract: '0x0000000000000000000000000000000000000000',
      },
      types: {
        'HyperliquidTransaction:UsdSend': [
          { name: 'hyperliquidChain', type: 'string' },
          { name: 'destination', type: 'string' },
          { name: 'amount', type: 'string' },
          { name: 'time', type: 'uint64' },
        ],
      },
      primaryType: 'HyperliquidTransaction:UsdSend',
      message: {
        hyperliquidChain: a.hyperliquidChain,
        destination: a.destination,
        amount: a.amount,
        time: BigInt(a.time),
      },
      signature: { r: b.signature.r, s: b.signature.s, v: BigInt(b.signature.v) },
    })
  ).toLowerCase();
  const to = a.destination.toLowerCase();
  const amt = micros(a.amount);
  const fee = known(to) ? 0n : FEE;
  const have = balances.get(from) ?? 0n;
  if (!balances.has(from))
    return Response.json({
      status: 'err',
      response: `Must deposit before performing actions. User: ${from}`,
    });
  if (have < amt + fee)
    return Response.json({ status: 'err', response: 'Insufficient balance for withdrawal' });
  balances.set(from, have - amt - fee);
  balances.set(to, (balances.get(to) ?? 0n) + amt);
  ledger.push({
    time: Date.now(),
    hash: keccak256(toHex(`${from}${to}${b.nonce}`)),
    delta: { type: 'internalTransfer', user: from, destination: to, usdc: a.amount, fee: usd(fee) },
  });
  return Response.json({ status: 'ok', response: { type: 'default' } });
}

function info(b: { type: string; user?: string; startTime?: number; endTime?: number }): Response {
  const u = (b.user ?? '').toLowerCase();
  if (b.type === 'userRole') return Response.json({ role: known(u) ? 'user' : 'missing' });
  if (b.type === 'clearinghouseState') {
    const w = usd(balances.get(u) ?? 0n);
    return Response.json({ withdrawable: w, marginSummary: { accountValue: w } });
  }
  if (b.type === 'userNonFundingLedgerUpdates')
    return Response.json(
      ledger.filter(
        (l) =>
          (l.delta.user === u || l.delta.destination === u) &&
          l.time >= (b.startTime ?? 0) &&
          l.time <= (b.endTime ?? Number.MAX_SAFE_INTEGER),
      ),
    );
  return Response.json(null);
}

const server = Bun.serve({
  hostname: '127.0.0.1',
  port: Number(env('HYPERCORE_MOCK')),
  async fetch(req) {
    const p = new URL(req.url).pathname;
    const b = (req.method === 'POST' ? await req.json().catch(() => ({})) : {}) as Record<string, unknown>;
    if (p === '/exchange') return exchange(b as never);
    if (p === '/info') return info(b as never);
    if (p === '/__mock/fail') failN = Number(b.n ?? 1);
    else if (p === '/__mock/fail5xx') fail5xx = Number(b.n ?? 1);
    else if (p === '/__mock/credit') {
      const u = String(b.user).toLowerCase();
      balances.set(u, (balances.get(u) ?? 0n) + micros(String(b.usdc)));
    } else if (p !== '/__mock/state') return new Response('not found', { status: 404 });
    return Response.json({
      failN,
      fail5xx,
      balances: Object.fromEntries([...balances].map(([k, v]) => [k, usd(v)])),
      sends: ledger.length,
      ledger,
    });
  },
});
console.log(`hypercore mock on ${server.port}`);
