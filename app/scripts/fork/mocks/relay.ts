/**
 * Todo 20a: Relay mock for the fork (RELAY_API_URL points here). POST /quote asks the real public Relay API for the
 * same request on 99901 (keyless, chain-facts F31), rewrites the origin chain id to the fork's 31337, records the
 * order and returns it, so the reserve bridge signs the real approve + depository calls on the fork. A poller reads
 * USDC Transfer logs into the depository on the fork; a transfer matching an order's user and amount credits the
 * recipient's perp USDC in the HyperCore mock (the float refill). If the upstream is unreachable the quote answers
 * 503 (the app treats it as Relay unavailable) and the log says so: a timeout, not a bug.
 * Test switches: POST /__mock/fail {n} (next n quotes 503), GET /__mock/state. Env: RELAY_MOCK, HYPERCORE_MOCK,
 * ELY_FORK, RELAY_UPSTREAM (default https://api.relay.link).
 */
import { type Hex, toEventSelector } from 'viem';
import { elyUrl, env, FACTS, rpc, toHex } from '../lib';

const upstream = process.env.RELAY_UPSTREAM ?? 'https://api.relay.link';
const DEPOSITORY = '0x4cd00e387622c35bddb9b4c962c136462338bc31';
const TRANSFER = toEventSelector('Transfer(address,address,uint256)');
type Order = {
  id: number;
  user: string;
  recipient: string;
  amountIn: string;
  amountOut8: string;
  status: string;
  tx?: Hex;
};
const orders: Order[] = [];
let failN = 0;
let cursor = 0n;

async function quote(body: Record<string, unknown>): Promise<Response> {
  if (failN > 0) {
    failN--;
    return Response.json({ message: 'mock: forced failure' }, { status: 503 });
  }
  let q: Record<string, unknown>;
  try {
    const r = await fetch(`${upstream}/quote`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ ...body, originChainId: 99901 }),
      signal: AbortSignal.timeout(15_000),
    });
    if (!r.ok) return Response.json({ message: `upstream ${r.status}` }, { status: 503 });
    q = (await r.json()) as Record<string, unknown>;
  } catch (e) {
    console.log(`relay upstream unreachable (timeout, not a bug): ${(e as Error).name}`);
    return Response.json({ message: 'upstream unreachable' }, { status: 503 });
  }
  for (const s of (q.steps ?? []) as { items: { data: { chainId: number } }[] }[])
    for (const i of s.items) if (i.data.chainId === 99901) i.data.chainId = 31337;
  const d = q.details as { currencyIn: { amount: string }; currencyOut: { amount: string } };
  orders.push({
    id: orders.length + 1,
    user: String(body.user).toLowerCase(),
    recipient: String(body.recipient),
    amountIn: d.currencyIn.amount,
    amountOut8: d.currencyOut.amount,
    status: 'quoted',
  });
  return Response.json(q);
}

async function poll(): Promise<void> {
  try {
    const head = BigInt(await rpc<Hex>(elyUrl(), 'eth_blockNumber'));
    if (cursor === 0n) cursor = head;
    if (head <= cursor) return;
    const logs = await rpc<{ topics: Hex[]; data: Hex; transactionHash: Hex }[]>(elyUrl(), 'eth_getLogs', [
      {
        address: FACTS.usdc,
        topics: [TRANSFER, null, `0x${DEPOSITORY.slice(2).padStart(64, '0')}`],
        fromBlock: toHex(cursor + 1n),
        toBlock: toHex(head),
      },
    ]);
    cursor = head;
    for (const l of logs) {
      const from = `0x${(l.topics[1] ?? '').slice(26)}`;
      const o = orders.find(
        (x) => x.status === 'quoted' && x.user === from && BigInt(x.amountIn) === BigInt(l.data),
      );
      if (!o) continue;
      const out = BigInt(o.amountOut8);
      const usdc = `${out / 100_000_000n}.${(out % 100_000_000n).toString().padStart(8, '0').slice(0, 6)}`;
      await fetch(`http://127.0.0.1:${env('HYPERCORE_MOCK')}/__mock/credit`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ user: o.recipient, usdc }),
      });
      o.status = 'credited';
      o.tx = l.transactionHash;
    }
  } catch {
    // the fork is restarting; the next tick retries
  }
}
setInterval(() => void poll(), 2000);

const server = Bun.serve({
  hostname: '127.0.0.1',
  port: Number(env('RELAY_MOCK')),
  async fetch(req) {
    const p = new URL(req.url).pathname;
    const b = (req.method === 'POST' ? await req.json().catch(() => ({})) : {}) as Record<string, unknown>;
    if (p === '/quote' && req.method === 'POST') return quote(b);
    if (p === '/__mock/fail') failN = Number(b.n ?? 1);
    else if (p !== '/__mock/state') return new Response('not found', { status: 404 });
    return Response.json({ failN, orders });
  },
});
console.log(`relay mock on ${server.port}, upstream ${upstream}`);
