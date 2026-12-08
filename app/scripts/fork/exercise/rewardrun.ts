/**
 * Todo 20c, rows R25 to R28: the reward runner (14) and HyperCore delivery (15) on the Elysium fork with the real
 * USDC/WHYPE/kHYPE pools, the live Kyber API (routes replayed on the fork) and the fork's HyperCore mock.
 *
 * What is the shipped code: startRun/runToEnd (every step: indexer gate, pool read, draws, guard, Kyber route + build +
 * assertBuildSafe, swaps, deposits, root post, publish, hand-off), deliverEpoch, claimBuild through the API, the
 * indexer. What the harness sets (fork only):
 * - spend is seeded: runnerDeps.compute = the shipped computeCore over 25 seeded accounts and mixes, with the shipped
 *   creditsBefore (todo 15 fallback credits) and the on-chain HyperAddressRegistry links (the card spend feed has its
 *   own tests; R25 asks for a seeded mix);
 * - guardDeps.chainId = 99901: the guard's pool table is keyed by the real chain id, the fork runs as 31337;
 * - epoch windows: rewardSettings.launchEpochStart 4 days back and runnerDeps.now stepping one day per run, so three
 *   closed windows exist on a fresh fork;
 * - HyperCore: the route is switched on in-process, the client points at the fork mock with a throwaway in-memory key
 *   (no keystore is read).
 * The delivery rows are saved as area `delivery` (the fail-3 credit needs the next run, so both areas run here).
 */
import { type Address, erc20Abi, type Hex, parseEventLogs } from 'viem';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { feeSplitterAbi, rewardVaultAbi } from '../../../src/shared/abi';
import { env, FORK_DIR, rpc } from '../lib';
import { harness } from './app';
import { bank, Ctx, USDC } from './ctx';

const HOUR = 3_600_000;
const N = 25;
/** The distributor names native HYPE as the zero address; Kyber as 0xeee...e. */
const NATIVE = ['0x0000000000000000000000000000000000000000', '0xeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee'];

export async function rewardRun(c: Ctx): Promise<void> {
  const d = new Ctx('delivery');
  try {
    await body(c, d);
  } finally {
    d.save();
  }
}

/** The delivery area's rows are written by reward-run (see the header); this keeps them when run on its own. */
export async function delivery(c: Ctx): Promise<void> {
  const { existsSync, readFileSync } = await import('node:fs');
  const p = `${FORK_DIR}/rows/delivery.json`;
  if (!existsSync(p))
    throw new Error('delivery rows are written by the reward-run area: run --only reward-run');
  for (const r of JSON.parse(readFileSync(p, 'utf8'))) c.rows.push(r);
}

async function body(c: Ctx, d: Ctx): Promise<void> {
  const h = await harness(c);
  const { db, schema, eq } = h;
  const { and, sql } = await import('drizzle-orm');
  const { runnerDeps } = await import('../../../src/modules/runner/steps');
  const { guardDeps } = await import('../../../src/modules/runner/guard');
  const { HYPE_POOLS } = await import('../../../src/modules/runner/pools');
  const { startRun, runToEnd, loadState, LOCK_KEY, deserResult } = await import(
    '../../../src/modules/runner/run'
  );
  const { computeCore, creditsBefore } = await import('../../../src/modules/rewards/engine');
  const { rewardSettings } = await import('../../../src/modules/rewards/tiers');
  const { deliveryDeps, deliverEpoch } = await import('../../../src/modules/hyper/delivery');
  const { hlSettings, createHlClient } = await import('../../../src/modules/hyper/hlClient');
  const { getRedis } = await import('../../../src/lib/redis');
  type Mix = Record<string, number>;

  const vault = c.a.rewardVault as Address;
  const splitter = c.a.feeSplitter as Address;
  const chainNow = Number(await c.now()) * 1000;
  // epochs continue after whatever the distributor and the DB already hold, so the area can run again on one fork
  const lastChain = (await runnerDeps.distributor()).lastEpoch;
  const [mx] = await db
    .select({ m: sql<number>`coalesce(max(${schema.epochs.epoch}), 0)` })
    .from(schema.epochs);
  const base = Math.max(lastChain, Number(mx?.m ?? 0));
  const launch = new Date(Math.floor((chainNow - (base + 4) * 24 * HOUR) / HOUR) * HOUR);
  rewardSettings.launchEpochStart = launch.toISOString();
  rewardSettings.hypercoreRoute = true;
  const savedGuard = { ...guardDeps };
  guardDeps.chainId = () => 99901;
  await getRedis().del(LOCK_KEY);
  // BullMQ refuses a custom job id with more than two ':' (bullmq job.js "Custom Id cannot contain :"); the shipped
  // enqueue builds `${jobName}:${JSON.stringify(data)}` (finding in docs/handoffs/20c.md). Probe it once as a row, then
  // enqueue with a safe id so the run can reach its later steps.
  const shippedEnqueue = runnerDeps.enqueue;
  await c.check('reward-run.handoff-enqueue', 'success', async () => {
    try {
      await shippedEnqueue('hypercore:deliver', { epoch: 999_999 });
    } catch (err) {
      return {
        status: 'fail',
        revert: (err as Error).message,
        note: 'BUG: app/src/modules/runner/steps.ts:175 builds the BullMQ jobId as jobName + ":" + JSON.stringify(data) (hypercore:deliver:{"epoch":N}, 3 colons); BullMQ 6.4.0 throws "Custom Id cannot contain :", so the run hand-off step (run.ts:627) and runner.finalRun (router.ts:51) throw on every attempt. The harness enqueues with a colon-free id from here on.',
      };
    }
    return { note: 'enqueue accepted the job id' };
  });
  // fork warm-up: the first estimate of a Kyber route makes anvil fetch every pool slot from the public RPC, which can
  // outlast the app's 10 s RPC timeout; one untimed eth_estimateGas first (result ignored), then the shipped sign
  const shippedSign = runnerDeps.sign;
  runnerDeps.sign = (async (who: never, tx: { to: Address; data: Hex; value?: bigint }) => {
    await rpc(c.url, 'eth_estimateGas', [
      {
        from: runnerDeps.address(who),
        to: tx.to,
        data: tx.data,
        value: `0x${(tx.value ?? 0n).toString(16)}`,
      },
    ]).catch(() => undefined);
    return shippedSign(who, tx as never);
  }) as never;
  const { enqueue } = await import('../../../src/lib/queue');
  runnerDeps.enqueue = async (jobName: string, data: unknown) => {
    await enqueue('money', jobName, data, {
      jobId: `${jobName}-${JSON.stringify(data)}`.replaceAll(':', '-'),
    });
  };

  /** Real fees: USDC into the FeeSplitter, split() by anyone; 80% lands in the RewardVault (03). */
  const fees = async (usdc: number) => {
    const b = await bank(c, USDC(usdc + 10));
    await c.transferUsdc(b, splitter, USDC(usdc));
    await c.send(b, splitter, feeSplitterAbi, 'split', []);
  };

  // ---- 25 accounts: 3 passkey users who claim through the API, 22 EOAs (some linked to HyperCore on chain)
  const claimers = [
    await h.newUser('fork-r25-usdc', { card: false }),
    await h.newUser('fork-r25-hype', { card: false }),
    await h.newUser('fork-r25-khype', { card: false }),
  ];
  type A = { accountId: string; address: Address; linked: boolean; hyper?: Address };
  const accts: A[] = claimers.map((u) => ({ accountId: u.accountId, address: u.address, linked: false }));
  const { hashChallenge } = await import('../../../src/modules/accounts/userop');
  for (let i = accts.length; i < N; i++) {
    if (i % 4 === 0) {
      // linked: a passkey account that links a HyperCore address through hyper.linkChallenge + hyper.link (shipped)
      const u = await h.newUser(`fork-r25-hl-${i}`, { card: false });
      const k = privateKeyToAccount(generatePrivateKey());
      const td = await h.write<{
        domain: never;
        types: never;
        primaryType: never;
        message: Record<string, string>;
      }>('hyper.linkChallenge', { hyperAddress: k.address }, u.cookie);
      const sig = await k.signTypedData({
        ...td,
        message: { ...td.message, nonce: BigInt(td.message.nonce as string) },
      } as never);
      const l = await h.write<{ prepId: string; hash: Hex }>(
        'hyper.link',
        { hyperAddress: k.address, sig },
        u.cookie,
      );
      await h.submit(u, l.prepId, hashChallenge(l.hash));
      accts.push({ accountId: u.accountId, address: u.address, linked: true, hyper: k.address });
      continue;
    }
    const address = await c.fresh();
    const [row] = await db
      .insert(schema.accounts)
      .values({ address: address.toLowerCase() as Hex })
      .returning({ id: schema.accounts.id });
    accts.push({ accountId: row?.id as string, address, linked: false });
  }
  const rnd = (() => {
    let s = 20_251_208;
    return (lo: number, hi: number) => {
      s = (s * 1_103_515_245 + 12_345) % 2_147_483_648;
      return lo + (s % (hi - lo + 1));
    };
  })();
  const ASSETS = ['HYPE', 'kHYPE', 'USDC'];
  const mixA = new Map<string, Mix>();
  accts.forEach((a, i) => {
    if (i < 3) mixA.set(a.accountId, { [['USDC', 'HYPE', 'kHYPE'][i] as string]: 100 });
    else if (a.linked) mixA.set(a.accountId, { USDC_HL: 60, [ASSETS[i % 3] as string]: 40 });
    else {
      const x = rnd(10, 90);
      mixA.set(a.accountId, { [ASSETS[i % 3] as string]: x, [ASSETS[(i + 1) % 3] as string]: 100 - x });
    }
  });

  let owed = new Map<string, bigint>();
  let mixes = mixA;
  runnerDeps.compute = (async (w: { epoch: number }, pool: bigint) => {
    const credits = await creditsBefore(w.epoch);
    const values = accts.map((a) => ({
      accountId: a.accountId,
      address: a.address.toLowerCase() as Address,
      spendMicros: 0n,
      tier: 0 as const,
      owedMicros: owed.get(a.accountId) ?? 0n,
      linked: a.linked,
      creditMicros: credits.get(a.accountId) ?? 0n,
    }));
    return { window: w, ...computeCore(values as never, mixes as never, pool, USDC(2000)) };
  }) as never;

  const atDay = (n: number) => new Date(launch.getTime() + (base + n) * 24 * HOUR + HOUR);
  const leavesOf = async (epoch: number) =>
    db.select().from(schema.rewardLeaves).where(eq(schema.rewardLeaves.epoch, epoch));
  const drawsOf = async (epoch: number) => {
    const logs = await c.client.getLogs({ address: vault, fromBlock: 0n, toBlock: 'latest' });
    const evs = parseEventLogs({
      abi: rewardVaultAbi as never,
      logs,
      eventName: 'Draw' as never,
    }) as unknown as Array<{
      args: { epoch: bigint; route: number; amount: bigint };
      transactionHash: Hex;
    }>;
    return evs.filter((e) => Number(e.args.epoch) === epoch);
  };
  /** One run to its end with the shipped runner; returns the epoch, the last step and the run state. */
  const run = async (day: number) => {
    runnerDeps.now = () => atDay(day);
    await h.index();
    const { epoch } = await startRun({ now: atDay(day) });
    const last = await runToEnd(epoch);
    return { epoch, last, s: await loadState(epoch) };
  };
  const ROUTE_ID: Record<string, number> = { 'elysium:USDC': 0, 'elysium:HYPE': 1, 'elysium:kHYPE': 2 };
  /** Per Elysium route: the epoch's Draw events = the route total the run computed (spec 11, to the micro). */
  const reconcile = async (epoch: number) => {
    const leaves = await leavesOf(epoch);
    const draws = await drawsOf(epoch);
    const s = await loadState(epoch);
    const res = s?.result ? deserResult(s.result) : null;
    const leafUsd = leaves.reduce((x, l) => x + BigInt(l.usd), 0n);
    const drawn = draws.reduce((x, e) => x + e.args.amount, 0n);
    const per: string[] = [];
    const bad: string[] = [];
    for (const [route, id] of Object.entries(ROUTE_ID)) {
      const d = draws.filter((e) => Number(e.args.route) === id).reduce((x, e) => x + e.args.amount, 0n);
      const want = (res?.routeTotals as Record<string, bigint> | undefined)?.[route] ?? 0n;
      per.push(`${route} draw ${d} / total ${want}`);
      if (d !== want) bad.push(`${route}: Draw ${d} != route total ${want}`);
    }
    const hl = leaves.filter((l) => l.route === 'hypercore:USDC').reduce((x, l) => x + BigInt(l.usd), 0n);
    const [ep] = await db.select().from(schema.epochs).where(eq(schema.epochs.epoch, epoch));
    return { leaves, draws, leafUsd, drawn, hl, ep, per, bad, tx: draws[0]?.transactionHash };
  };

  // ================= R25: daily run, 25 accounts, all four routes =================
  let e0 = -1;
  await c.check('reward-run.e2e', 'success', async () => {
    await fees(1500);
    owed = new Map(accts.map((a) => [a.accountId, USDC(rnd(5, 40))]));
    const demand = [...owed.values()].reduce((s, x) => s + x, 0n);
    const r = await run(1);
    e0 = r.epoch;
    if (r.last !== 'hypercore_handed_off')
      throw new Error(`run ended at ${r.last}; state ${JSON.stringify(r.s?.swaps ?? {}).slice(0, 300)}`);
    const x = await reconcile(r.epoch);
    const problems: string[] = [];
    problems.push(...x.bad);
    if (x.drawn + x.hl !== x.leafUsd) problems.push(`Draw ${x.drawn} + HL ${x.hl} != leaves ${x.leafUsd}`);
    if (x.leafUsd !== demand) problems.push(`leaves ${x.leafUsd} != demand ${demand} (pool was enough)`);
    const routes = new Set(x.leaves.map((l) => l.route));
    for (const want of ['elysium:HYPE', 'elysium:kHYPE', 'elysium:USDC', 'hypercore:USDC'])
      if (!routes.has(want)) problems.push(`no ${want} leaf`);
    const swapped = Object.entries(r.s?.swaps ?? {}).map(
      ([k, v]) => `${k}:${(v as { status?: string }).status}`,
    );
    const pub = await h.live<{ sha256: string; file: { root?: string } }>('epochs.leaves', {
      epoch: r.epoch,
    });
    if (pub.status !== 200) problems.push(`epochs.leaves HTTP ${pub.status}`);
    if (problems.length) throw new Error(problems.join('; '));
    return {
      ...(x.tx ? { tx: x.tx } : {}),
      apiView: `epochs.leaves ${r.epoch} sha256 ${pub.data.sha256.slice(0, 18)}...`,
      note: `epoch ${r.epoch}: 25 accounts, demand ${demand} micros; ${x.per.join('; ')}; Draw ${x.drawn} + hypercore ${x.hl} (drawn by 15's bridge refill) = leaves ${x.leafUsd} (to the micro); swaps ${swapped.join(', ')}; status ${x.ep?.status}; live Kyber routes on the fork; spend seeded (see header).`,
    };
  });

  // ================= R26: short pool =================
  let e1 = -1;
  const hlAcct = accts.find((a) => a.linked) as A;
  await c.check('reward-run.short-pool', 'success', async () => {
    owed = new Map(accts.map((a) => [a.accountId, USDC(60)]));
    mixes = new Map<string, Mix>(
      accts.map((a) => [a.accountId, (a === hlAcct ? { USDC_HL: 100 } : { USDC: 100 }) as Mix]),
    );
    const pool = (await c.usdc(vault)) as bigint;
    const demand = USDC(60) * BigInt(N);
    if (pool >= demand) throw new Error(`pool ${pool} is not short of demand ${demand}`);
    const r = await run(2);
    e1 = r.epoch;
    const x = await reconcile(r.epoch);
    const scaleE18 = (pool * 10n ** 18n) / demand;
    const problems: string[] = [];
    if (r.last !== 'hypercore_handed_off') problems.push(`ended at ${r.last}`);
    problems.push(...x.bad);
    if (BigInt(x.ep?.scale ?? '0') !== scaleE18)
      problems.push(`epoch scale ${x.ep?.scale}, want ${scaleE18}`);
    const per = x.leaves.map((l) => BigInt(l.usd));
    const want = (USDC(60) * pool) / demand;
    if (per.some((p) => p !== want))
      problems.push(`a leaf differs from ${want}: ${per.slice(0, 5).join(',')}`);
    const pub = await h.live<{ file: Record<string, unknown> }>('epochs.leaves', { epoch: r.epoch });
    const fileScale = JSON.stringify(pub.data?.file ?? {}).match(/"scale[A-Za-z0-9]*":"?(\d+)/)?.[1];
    if (fileScale !== scaleE18.toString()) problems.push(`published scale ${fileScale}`);
    if (problems.length) throw new Error(problems.join('; '));
    return {
      ...(x.tx ? { tx: x.tx } : {}),
      apiView: `epochs.leaves ${r.epoch}: scale ${fileScale}`,
      note: `pool ${pool} < demand ${demand}: scale ${scaleE18} (1e18) applied to all 25 (each ${want}); Draw ${x.drawn} = leaves`,
    };
  });

  // ================= R27: two-pool disagreement > 1% =================
  await c.check('reward-run.guard-fails', 'success', async () => {
    await fees(1500);
    owed = new Map(accts.map((a) => [a.accountId, USDC(10)]));
    mixes = new Map<string, Mix>(
      accts.map((a) => [a.accountId, (a === hlAcct ? { USDC: 100 } : { HYPE: 50, USDC: 50 }) as Mix]),
    );
    // pool B reads 200 ticks (about 2%) higher over the TWAP window: the guard must fail closed
    const b = (HYPE_POOLS[1] as { address: Address }).address.toLowerCase();
    guardDeps.observe = async (pool: Address, w: number) => {
      const r = await savedGuard.observe(pool, w);
      return pool.toLowerCase() === b ? [r[0], r[1] + 200n * BigInt(w)] : r;
    };
    const first = await run(3);
    const st = first.s?.swaps?.HYPE as { status?: string } | undefined;
    if (first.s?.done.includes('posted' as never)) throw new Error('posted while the guard failed');
    // after the retry window (GUARD_RETRY_WINDOW_SEC) the HYPE share is paid in USDC
    const { config } = await import('../../../src/config');
    runnerDeps.now = () => new Date(atDay(3).getTime() + (config.GUARD_RETRY_WINDOW_SEC + 60) * 1000);
    const last = await runToEnd(first.epoch);
    guardDeps.observe = savedGuard.observe;
    const x = await reconcile(first.epoch);
    const fb = x.leaves.filter((l) => l.route === 'elysium:HYPE');
    const problems: string[] = [];
    if (!(last === 'hypercore_handed_off' || last === 'published')) problems.push(`ended at ${last}`);
    if (fb.length === 0 || fb.some((l) => l.status !== 'route_fallback'))
      problems.push(`HYPE leaves ${fb.map((l) => l.status).join(',') || 'none'}`);
    problems.push(...x.bad);
    const creditNote = '';
    if (problems.length) throw new Error(problems.join('; '));
    return {
      ...(x.tx ? { tx: x.tx } : {}),
      note: `epoch ${first.epoch}: first pass delayed (HYPE swap ${st?.status ?? 'not started'}, pools disagree > 1%), after the retry window the HYPE share was paid in USDC (leaves route_fallback); Draw = leaves${creditNote}`,
    };
  });
  // ================= R25 claims (after the 1 h veto window) =================
  await c.check('reward-run.claims', 'success', async () => {
    if (e0 < 0) throw new Error('no epoch');
    await c.warp(3_700);
    const [ep] = await db
      .select({ status: schema.epochs.status })
      .from(schema.epochs)
      .where(eq(schema.epochs.epoch, e0));
    if (ep?.status !== 'published')
      throw new Error(
        `FINDING (BUG, app): epoch ${e0} is "${ep?.status}" although the runner state says published; ` +
          'app/src/modules/indexer/handlers.ts:98-101 setEpochStatus overwrites published with posted when the indexer applies ' +
          'the EpochPosted event after the runner published, so rewards.claimBuild answers "epoch is not claimable" (runner/claims.ts:33)',
      );
    const got: string[] = [];
    const tokens: Record<string, Address | null> = {
      USDC: h.usdc,
      HYPE: null,
      kHYPE: '0x248888d396a546a69a188f3deb476964e581e9d0',
    };
    let tx: Hex | undefined;
    for (const [i, u] of claimers.entries()) {
      const asset = ['USDC', 'HYPE', 'kHYPE'][i] as string;
      const t = tokens[asset] ?? null;
      const bal = () =>
        t
          ? (c.read<bigint>(t, erc20Abi, 'balanceOf', [u.address]) as Promise<bigint>)
          : c.client.getBalance({ address: u.address });
      const before = await bal();
      const b = await h.write<{
        prepId: string;
        challenge: string;
        assets: Array<{ asset: string; amount: string }>;
      }>('rewards.claimBuild', { epoch: e0 }, u.cookie);
      const s = await h.submit(u, b.prepId, b.challenge);
      tx ??= s.tx;
      const delta = (await bal()) - before;
      const item = b.assets.find((x) =>
        t ? x.asset.toLowerCase() === t.toLowerCase() : NATIVE.includes(x.asset.toLowerCase()),
      );
      if (!item || BigInt(item.amount) <= 0n)
        throw new Error(`${asset}: claim items ${JSON.stringify(b.assets)}`);
      // native HYPE: the account paid no gas (sponsored), so the delta is the claim
      if (delta !== BigInt(item.amount)) throw new Error(`${asset}: balance +${delta}, claim ${item.amount}`);
      got.push(`${asset} +${delta}`);
    }
    return {
      ...(tx ? { tx } : {}),
      note: `rewards.claimBuild + passkey UserOp for epoch ${e0}: ${got.join(', ')}`,
    };
  });
  // ================= R28 ok: HyperCore delivery through the fork mock =================
  const mock = `http://127.0.0.1:${env('HYPERCORE_MOCK')}`;
  const rewardsKey = privateKeyToAccount(generatePrivateKey());
  hlSettings.enabled = true;
  hlSettings.apiUrl = mock;
  hlSettings.rewardsAddress = rewardsKey.address;
  const hl = createHlClient({ baseUrl: mock, user: rewardsKey.address, signer: rewardsKey });
  deliveryDeps.hl = () => hl;
  const post = (p: string, b: unknown) =>
    fetch(`${mock}${p}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(b),
    });
  await post('/__mock/credit', { user: rewardsKey.address, usdc: '10000' });
  const hlRows = async (epoch: number) =>
    db.select().from(schema.hlDeliveries).where(eq(schema.hlDeliveries.epoch, epoch));

  await d.check('delivery.usdsend-ok', 'success', async () => {
    if (e0 < 0) throw new Error('reward-run.e2e did not run');
    const out = await deliverEpoch(e0);
    let rows = await hlRows(e0);
    for (let i = 0; i < 5 && rows.some((r) => r.status === 'sent'); i++) {
      await deliverEpoch(e0);
      rows = await hlRows(e0);
    }
    const state = (await (await fetch(`${mock}/__mock/state`)).json()) as { sends?: unknown[] };
    const linked = accts.filter((a) => a.linked).length;
    const done = rows.filter((r) => r.status === 'sent' || r.status === 'confirmed');
    if (rows.length !== linked || done.length !== linked)
      throw new Error(`rows ${rows.length}, sent ${done.length}, linked ${linked}: ${JSON.stringify(out)}`);
    return {
      note: `epoch ${e0}: ${done.length} usdSend to the linked HyperCore addresses (${rows.map((r) => r.status).join(',')}); mock recorded ${state.sends?.length ?? '?'} sends; ${JSON.stringify(out)}`,
    };
  });

  // ================= R28 fail: 3 failed sends -> next epoch's USDC leaf =================
  await d.check('delivery.fail-3-then-usdc-leaf', 'success', async () => {
    if (e1 < 0) throw new Error('reward-run.short-pool did not run');
    await post('/__mock/fail', { n: 3 });
    for (let i = 0; i < 4; i++) await deliverEpoch(e1);
    const [row] = (await hlRows(e1)).filter((r) => r.accountId === hlAcct.accountId);
    if (row?.status !== 'fallback')
      throw new Error(`row ${row?.status} after 3 failed sends (attempts ${row?.attempts})`);
    const notes = await db
      .select()
      .from(schema.notifications)
      .where(
        and(
          eq(schema.notifications.accountId, hlAcct.accountId),
          eq(schema.notifications.kind, 'hyper_fallback'),
        ),
      );
    if (notes.length === 0) throw new Error('no hyper_fallback notice');
    const credit = BigInt(row.amount);
    // the next run (USDC only, no swap) carries the credit in that account's elysium:USDC leaf
    owed = new Map(accts.map((a) => [a.accountId, USDC(2)]));
    mixes = new Map<string, Mix>(accts.map((a) => [a.accountId, { USDC: 100 } as Mix]));
    await fees(200);
    const next = await run(4);
    const leaves = await leavesOf(next.epoch);
    const usdcLeaf = leaves.find((l) => l.accountId === hlAcct.accountId && l.route === 'elysium:USDC');
    const [old] = await db
      .select()
      .from(schema.rewardLeaves)
      .where(and(eq(schema.rewardLeaves.epoch, e1), eq(schema.rewardLeaves.accountId, hlAcct.accountId)));
    if (BigInt(usdcLeaf?.usd ?? '0') !== USDC(2) + credit)
      throw new Error(
        `epoch ${next.epoch} USDC leaf ${usdcLeaf?.usd}, want ${USDC(2) + credit} (run ${next.last})`,
      );
    return {
      note: `epoch ${e1}: 3 failed usdSend (attempts ${row.attempts}) -> status fallback, hyper_fallback notice recorded; epoch ${next.epoch} USDC leaf ${usdcLeaf?.usd} = 2.00 owed + ${credit} credit; old HL leaf now ${old?.status}`,
    };
  });
  Object.assign(guardDeps, savedGuard);
}
