/**
 * Todo 20c: the shared service harness. Users are real passkey Kernel accounts (09) signed in with a server session;
 * every write goes through the shipped tRPC app (buildApp, the same Hono + tRPC stack the API runs) in this process,
 * and every read that the todo calls "the API view" goes to the RUNNING API on the fork (FORK API port) over HTTP, after
 * the shipped indexer (runOnce) has applied the blocks. Worker jobs (filler, refunder, keeper, runner, delivery) are
 * called in-process with their shipped code; the worker itself is stopped for the run (exercise.ts).
 *
 * Escrow rows are auto-reload only since the issue fee change: harness() turns manual escrow and auto-reload on in this
 * process (both are off at launch).
 * Cards run in IZIPAY_MODE=mock from the fork env (the launch mode until BACKLOG 7, runbooks/11): the live provider
 * reaches the fork's izipay mock since BACKLOG 55, but every live fill refunds by design (reload/float.ts).
 * - BACKLOG 51: the API's bundler is Alto without a paymaster on the fork, so this process points the account service
 *   and the session-key sender at the fork's sponsor proxy (fork VerifyingPaymaster).
 */
import { type Address, type Hex, parseEventLogs } from 'viem';
import { reloadEscrowAbi } from '../../../src/shared/abi';
import { env, FACTS, rpc } from '../lib';
import { services } from './account';
import { bank, type Ctx, USDC } from './ctx';

/** Empty since BACKLOG 54/55 merged (the rows no longer need a workaround). */
export const WORKAROUND = '';

let lastPrice = 0;
/**
 * The worker's runner:price job (shipped refreshHypePrice: the guarded HYPE TWAP from the fork's real pools, published
 * to Redis) run in-process at most every 2 min while the worker is stopped; the sponsor adopts it as the API does.
 */
export async function runPriceJob(): Promise<void> {
  if (Date.now() - lastPrice < 120_000) return;
  const { refreshHypePrice } = await import('../../../src/modules/runner/price');
  const { setLiveHypePrice } = await import('../../../src/modules/accounts/sponsor');
  const p = await refreshHypePrice();
  if (!p) throw new Error('runner:price guard published no HYPE price (see the logged reason)');
  setLiveHypePrice(p);
  lastPrice = Date.now();
}

export async function harness(c: Ctx) {
  const base = await services(c);
  const { svc, newAccount, waitOp, sponsorUrl } = base;
  const { db } = await import('../../../src/db/client');
  const schema = await import('../../../src/db/schema');
  const { eq } = await import('drizzle-orm');
  const { sessionOpDeps } = await import('../../../src/modules/autoreload/sessionOp');
  sessionOpDeps.rpc = (async (method: string, params: unknown[]) =>
    rpc(sponsorUrl, method, params, 1)) as never;
  sessionOpDeps.client = (() => c.client) as never;
  // issue fee: manual escrow reloads are off at launch (reload.build answers 409; top-ups are paid directly) and so is
  // auto-reload. These rows exercise the escrow engine auto-reload uses, so this process turns both on in-process
  // (the running API keeps the launch defaults; its reads are unaffected).
  const { reloadRouteSettings } = await import('../../../src/modules/reload/router');
  const { reloadGateDeps } = await import('../../../src/modules/accounts/reloadGate');
  const { autoreloadSettings } = await import('../../../src/modules/autoreload/router');
  reloadRouteSettings.manualEscrow = () => true;
  reloadGateDeps.autoreloadEnabled = () => true;
  autoreloadSettings.enabled = () => true;
  const { keeperDeps } = await import('../../../src/modules/autoreload/keeper');
  keeperDeps.enabled = () => true;
  const testing = await import('../../../src/api/testing');
  const app = testing.testApp();
  const origin = (process.env.CORS_ORIGINS ?? '').split(',')[0] || testing.ORIGIN;
  const apiUrl = `http://127.0.0.1:${env('API')}`;

  /** In-process tRPC call (writes). Throws with the tRPC error on a non-200. */
  async function write<T>(path: string, input: unknown, cookie: string, ip?: string): Promise<T> {
    // the worker is stopped for the run, so its runner:price job runs here, in-process, as the worker would
    await runPriceJob();
    const r = await testing.call(app, path, input, { cookie, origin, ...(ip ? { ip } : {}) });
    if (r.status !== 200) {
      const e = new Error(`${path} ${r.status}: ${JSON.stringify(r.body).slice(0, 300)}`) as Error & {
        status?: number;
        body?: unknown;
      };
      e.status = r.status;
      e.body = r.body;
      throw e;
    }
    return testing.data<T>(r);
  }
  /** In-process call that may fail: returns status and body. */
  const tryWrite = (path: string, input: unknown, cookie: string, type: 'query' | 'mutation' = 'mutation') =>
    testing.call(app, path, input, { cookie, type, origin });

  /** The running API (port API) over HTTP: a query, as the site sends it. */
  async function live<T>(
    path: string,
    input: unknown,
    cookie?: string,
  ): Promise<{ status: number; data: T; ms: number }> {
    const q = input === undefined ? '' : `?input=${encodeURIComponent(JSON.stringify(input))}`;
    const t0 = performance.now();
    const res = await fetch(`${apiUrl}/trpc/${path}${q}`, { headers: cookie ? { cookie } : {} });
    const ms = Math.round(performance.now() - t0);
    const body = (await res.json().catch(() => null)) as { result?: { data: T } } | null;
    return { status: res.status, data: body?.result?.data as T, ms };
  }

  /** The shipped indexer over every new block; returns the wall time of the passes (spec M4). */
  async function index(): Promise<number> {
    const { runOnce, defaultDeps } = await import('../../../src/modules/indexer/indexer');
    const { config } = await import('../../../src/config');
    for (let i = 0; i <= config.INDEXER_CONFIRMATIONS; i++) await rpc(c.url, 'evm_mine', []);
    const t0 = performance.now();
    const deps = defaultDeps();
    for (let i = 0; i < 50; i++) {
      const r = await runOnce(deps);
      if (r.to >= r.head - config.INDEXER_CONFIRMATIONS || r.logs === 0) break;
    }
    // the statements transfer indexer (pay_in, pay_out, fund_in) is its own worker job
    const { indexTransfers } = await import('../../../src/modules/statements/transfers');
    for (let i = 0; i < 50; i++) if (!(await indexTransfers())) break;
    return Math.round(performance.now() - t0);
  }

  type User = Awaited<ReturnType<typeof newUser>>;
  /** A signed-in passkey account with USDC and (optionally) an issued, bound card made through card.create. */
  async function newUser(name: string, opts: { usdc?: number; card?: boolean; fresh?: boolean } = {}) {
    const a = await newAccount(name);
    const s = await testing.signIn(db as never, {
      address: a.address,
      accountId: a.accountId,
      fresh: opts.fresh ?? true,
    });
    if (opts.usdc) await c.transferUsdc(await bank(c, USDC(opts.usdc + 100)), a.address, USDC(opts.usdc));
    let cardId = '';
    let providerCardId = '';
    let cardRef: Hex = '0x';
    if (opts.card !== false) {
      const card = await write<{ id: string }>('card.create', {}, s.cookie);
      cardId = card.id;
      const [row] = await db.select().from(schema.cards).where(eq(schema.cards.id, cardId));
      if (!row?.cardRef || row.status !== 'issued')
        throw new Error(`card ${cardId} not issued (${row?.status})`);
      providerCardId = row.providerCardId as string;
      cardRef = row.cardRef as Hex;
    }
    return { ...a, cookie: s.cookie, cardId, providerCardId, cardRef };
  }

  /** Signs a prepared op with the user's passkey through account.submit and waits for it on chain. */
  async function submit(u: User, prepId: string, challenge: string) {
    const r = await write<{ userOpHash: Hex }>(
      'account.submit',
      { id: prepId, assertion: u.auth.assert(challenge) },
      u.cookie,
    );
    const s = await waitOp(r.userOpHash);
    const rc = await svc.currentBundler().receipt(r.userOpHash);
    if (s.status !== 'success' || !rc) throw new Error(`UserOp ${r.userOpHash} ${s.status}`);
    return { opHash: r.userOpHash, tx: rc.txHash as Hex };
  }

  /** The Opened event of a tx (id, amount, fee). */
  async function opened(tx: Hex) {
    const rc = await c.client.getTransactionReceipt({ hash: tx });
    const ev = parseEventLogs({ abi: reloadEscrowAbi as never, logs: rc.logs, eventName: 'Opened' as never });
    const e = ev[0] as unknown as
      | { args: { id: bigint; amount: bigint; fee: bigint; cardRef: Hex; orderRef: Hex } }
      | undefined;
    if (!e) throw new Error(`no Opened event in ${tx}`);
    return { ...e.args, gasUsed: rc.gasUsed };
  }

  /** Escrow USDC balance equals the sum of open orders (amount + fee), read from the chain. */
  async function escrowConsistent(): Promise<string | null> {
    const escrow = c.a.reloadEscrow as Address;
    const next = (await c.read<bigint>(escrow, reloadEscrowAbi, 'nextId').catch(() => 0n)) as bigint;
    let sum = 0n;
    for (let i = 1n; i < next; i++) {
      const o = (await c.read(escrow, reloadEscrowAbi, 'orders', [i])) as unknown as readonly unknown[] & {
        status?: number;
        amount?: bigint;
        fee?: bigint;
      };
      const status = Number(o.status ?? (o as readonly unknown[])[1]);
      if (status === 1) sum += BigInt(o.amount ?? 0n) + BigInt(o.fee ?? 0n);
    }
    const bal = await c.usdc(escrow);
    const openTotal = await c.read<bigint>(escrow, reloadEscrowAbi, 'openTotal');
    return bal === sum && openTotal === sum
      ? null
      : `escrow holds ${bal}, openTotal ${openTotal}, open orders sum ${sum}`;
  }

  const izipay = `http://127.0.0.1:${env('IZIPAY_MOCK')}`;
  /** izipay mock test switch (fail-next-reload, freeze, spend). */
  async function supplier(path: string, body: unknown): Promise<unknown> {
    const r = await fetch(`${izipay}/__mock/${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
    if (!r.ok) throw new Error(`izipay mock ${path}: HTTP ${r.status}`);
    return r.json();
  }
  /** The card balance the supplier reports (micros), through the shipped adapter. */
  async function cardBalance(providerCardId: string): Promise<bigint> {
    const { adapter } = await import('../../../src/modules/cards/adapter');
    return (await adapter().getCardBalance(providerCardId)).balanceMicros;
  }
  /** Sets the mock supplier's card balance (micros, Redis-backed mock adapter). */
  async function setCardBalance(providerCardId: string, micros: bigint): Promise<void> {
    const { providerScope } = await import('../../../src/modules/cards/settings');
    const { getRedis } = await import('../../../src/lib/redis');
    const key = `cards:mock:${providerScope()}:card:${providerCardId}`;
    const card = JSON.parse((await getRedis().get(key)) as string) as { balance: string };
    card.balance = micros.toString();
    await getRedis().set(key, JSON.stringify(card));
  }
  /** A card purchase on the mock (lowers the balance). */
  async function spend(providerCardId: string, micros: bigint): Promise<void> {
    await supplier('spend', { card_id: providerCardId, amount: (Number(micros) / 1e6).toFixed(6) });
  }

  /** The fork's chain time as a Date (refund and keeper passes compare against chain deadlines). */
  const chainDate = async () => new Date(Number(await c.now()) * 1000);

  return {
    ...base,
    db,
    schema,
    eq,
    app,
    write,
    tryWrite,
    live,
    index,
    newUser,
    submit,
    opened,
    escrowConsistent,
    supplier,
    setCardBalance,
    cardBalance,
    spend,
    chainDate,
    usdc: FACTS.usdc as Address,
    signIn: testing.signIn,
    freshIp: testing.freshIp,
  };
}
export type Harness = Awaited<ReturnType<typeof harness>>;
export type HUser = Awaited<ReturnType<Harness['newUser']>>;
