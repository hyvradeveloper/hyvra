/**
 * Todo 20a: izipay mock for the fork (port of the base project's dev/izipay-mock, shaped to app/src/modules/cards/
 * provider.ts and adapter.ts). Checks the bearer key and the request HMAC exactly as the live supplier would, keeps
 * cards, reloads (top-ups), balances and a transaction feed in memory, and posts signed webhooks to the API.
 *   Supplier API (under /api/v1): POST /cards/issue, POST /cards/:id/topup, GET /topups/:id, GET /cards/:id,
 *   GET /cards/:id/transactions.  Test switches: POST /__mock/fail-next-reload {n}, POST /__mock/freeze
 *   {card_id, frozen}, POST /__mock/spend {card_id, amount, mcc?, merchant?, currency?}, GET /__mock/state.
 * Env: IZIPAY_MOCK (port), IZIPAY_API_KEY, IZIPAY_API_SECRET, IZIPAY_WEBHOOK_SECRET, WEBHOOK_URL,
 * TOPUP_DELAY_MS (default 500). Generated per run by up.sh into backend.env.fork; never committed.
 */
import { createHmac, timingSafeEqual } from 'node:crypto';
import { env } from '../lib';

const apiKey = env('IZIPAY_API_KEY');
const apiSecret = env('IZIPAY_API_SECRET');
const hookSecret = env('IZIPAY_WEBHOOK_SECRET');
const hookUrl = env('WEBHOOK_URL');
const delayMs = Number(process.env.TOPUP_DELAY_MS ?? '500');

type Txn = {
  transaction_id: string;
  amount: string;
  currency: string;
  is_credit: boolean;
  status: string;
  occurred_at: string;
  mcc?: string;
  merchant?: string;
};
type Card = { card_id: string; ref: string; last4: string; balance: bigint; frozen: boolean; txns: Txn[] };
type Topup = {
  topup_id: string;
  card_id: string;
  amount: bigint;
  status: 'pending' | 'completed' | 'failed';
};

const cards = new Map<string, Card>();
const topups = new Map<string, Topup>();
const idem = new Map<string, unknown>();
const hooks: { type: string; status: number }[] = [];
let failNext = 0;
let seq = 0;
const id = (p: string) => `${p}${Date.now().toString(36)}${(++seq).toString(36)}`;

const micros = (d: string): bigint => {
  const [w = '0', f = ''] = d.split('.');
  return BigInt(w) * 1_000_000n + BigInt(`${f}000000`.slice(0, 6));
};
const dec = (m: bigint): string => {
  const neg = m < 0n;
  const a = neg ? -m : m;
  return `${neg ? '-' : ''}${a / 1_000_000n}.${(a % 1_000_000n).toString().padStart(6, '0')}`;
};
const ok = (data: unknown) => Response.json({ success: true, data });
const err = (status: number, message: string) => Response.json({ success: false, message }, { status });

async function webhook(type: string, data: Record<string, string>): Promise<void> {
  const body = JSON.stringify({ id: id('evt_'), type, created: Math.floor(Date.now() / 1000), data });
  const sig = createHmac('sha256', hookSecret).update(body).digest('hex');
  try {
    const r = await fetch(hookUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-izipay-signature': sig },
      body,
    });
    hooks.push({ type, status: r.status });
  } catch {
    hooks.push({ type, status: 0 });
  }
}

function authorized(req: Request, url: URL, body: string): boolean {
  if (req.headers.get('authorization') !== `Bearer ${apiKey}`) return false;
  const ts = req.headers.get('x-timestamp') ?? '';
  const sig = req.headers.get('x-signature') ?? '';
  if (!/^[a-f0-9]{64}$/.test(sig) || Math.abs(Date.now() / 1000 - Number(ts)) > 300) return false;
  const want = createHmac('sha256', apiSecret)
    .update(`${ts}\n${req.method}\n${url.pathname}${url.search}\n${body}`)
    .digest();
  return timingSafeEqual(want, Buffer.from(sig, 'hex'));
}

const cardView = (c: Card) => ({
  card_id: c.card_id,
  issue_status: 'issued',
  status: c.frozen ? 'frozen' : 'active',
  card: { last4: c.last4, balance: dec(c.balance) },
  reveal_url: `https://cards.mock.invalid/reveal/${c.card_id}`,
});

function settle(t: Topup): void {
  setTimeout(() => {
    const c = cards.get(t.card_id);
    if (!c || t.status !== 'pending') return;
    t.status = 'completed';
    c.balance += t.amount;
    c.txns.unshift({
      transaction_id: id('txn_'),
      amount: dec(t.amount),
      currency: 'USD',
      is_credit: true,
      status: 'completed',
      occurred_at: new Date().toISOString(),
      merchant: 'Card reload',
    });
    void webhook('topup.completed', { card_id: c.card_id, topup_id: t.topup_id });
  }, delayMs);
}

async function control(req: Request, path: string): Promise<Response> {
  const b = (req.method === 'POST' ? await req.json() : {}) as Record<string, unknown>;
  if (path === '/__mock/fail-next-reload') failNext = Number(b.n ?? 1);
  else if (path === '/__mock/freeze') {
    const c = cards.get(String(b.card_id));
    if (!c) return err(404, 'no card');
    c.frozen = b.frozen !== false;
  } else if (path === '/__mock/spend') {
    const c = cards.get(String(b.card_id));
    if (!c) return err(404, 'no card');
    const amt = micros(String(b.amount));
    const declined = c.frozen || amt > c.balance;
    if (!declined) c.balance -= amt;
    const t: Txn = {
      transaction_id: id('txn_'),
      amount: dec(amt),
      currency: String(b.currency ?? 'USD'),
      is_credit: false,
      status: declined ? 'declined' : 'completed',
      occurred_at: new Date().toISOString(),
      ...(b.mcc ? { mcc: String(b.mcc) } : {}),
      merchant: String(b.merchant ?? 'Mock merchant'),
    };
    c.txns.unshift(t);
    await webhook('card.transaction', { card_id: c.card_id, transaction_id: t.transaction_id });
    return Response.json({ transaction: t, balance: dec(c.balance) });
  } else if (path !== '/__mock/state') return err(404, 'unknown switch');
  return Response.json({
    failNext,
    cards: [...cards.values()].map(cardView),
    topups: [...topups.values()].map((t) => ({ ...t, amount: dec(t.amount) })),
    hooks,
  });
}

const server = Bun.serve({
  hostname: '127.0.0.1',
  port: Number(env('IZIPAY_MOCK')),
  async fetch(req) {
    const url = new URL(req.url);
    if (url.pathname.startsWith('/__mock/')) return control(req, url.pathname);
    const body = req.method === 'POST' ? await req.text() : '';
    if (!authorized(req, url, body)) return err(401, 'bad signature');
    const key = req.headers.get('x-idempotency-key');
    if (key && idem.has(key)) return ok(idem.get(key));
    const p = url.pathname.replace(/^\/api\/v1/, '');
    let m: RegExpMatchArray | null = null;
    const at = (re: RegExp): boolean => {
      m = p.match(re);
      return m !== null;
    };
    let data: unknown;
    if (req.method === 'POST' && p === '/cards/issue') {
      const b = JSON.parse(body) as { client_card_ref?: string };
      const c: Card = {
        card_id: id('card_'),
        ref: String(b.client_card_ref ?? ''),
        last4: String(1000 + (seq % 9000)),
        balance: 0n,
        frozen: false,
        txns: [],
      };
      cards.set(c.card_id, c);
      data = cardView(c);
      void webhook('card.issued', { card_id: c.card_id, client_card_ref: c.ref });
    } else if (req.method === 'POST' && at(/^\/cards\/([\w-]+)\/topup$/)) {
      const c = cards.get((m as unknown as RegExpMatchArray)[1] as string);
      if (!c) return err(404, 'no card');
      const t: Topup = {
        topup_id: id('top_'),
        card_id: c.card_id,
        amount: micros(String(JSON.parse(body).amount)),
        status: 'pending',
      };
      topups.set(t.topup_id, t);
      if (failNext > 0) {
        failNext--;
        t.status = 'failed';
      } else settle(t);
      data = { topup_id: t.topup_id, status: t.status, amount: dec(t.amount) };
    } else if (req.method === 'GET' && at(/^\/topups\/([\w-]+)$/)) {
      const t = topups.get((m as unknown as RegExpMatchArray)[1] as string);
      if (!t) return err(404, 'no topup');
      data = { topup_id: t.topup_id, status: t.status };
    } else if (req.method === 'GET' && at(/^\/cards\/([\w-]+)\/transactions$/)) {
      const c = cards.get((m as unknown as RegExpMatchArray)[1] as string);
      if (!c) return err(404, 'no card');
      const off = Number(url.searchParams.get('offset') ?? '0');
      data = { transactions: c.txns.slice(off, off + Number(url.searchParams.get('limit') ?? '100')) };
    } else if (req.method === 'GET' && at(/^\/cards\/([\w-]+)$/)) {
      const c = cards.get((m as unknown as RegExpMatchArray)[1] as string);
      if (!c) return err(404, 'no card');
      data = cardView(c);
    } else return err(404, 'not found');
    if (key) idem.set(key, data);
    return ok(data);
  },
});
console.log(`izipay mock on ${server.port}, webhooks to ${hookUrl}`);
