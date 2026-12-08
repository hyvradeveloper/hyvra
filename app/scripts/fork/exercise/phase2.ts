/**
 * Todo 23 R4 (lane 23c): row `phase2.tiered-reward-run` on the full fork stack.
 *   bun run scripts/fork/exercise.ts --phase2        (= --only phase2; run it last, on its own)
 *
 * After phase 1 (up.sh's ForkDeploy): a mock $HYVR with 9 decimals is deployed on the fork, phase 2 runs through the
 * shipped owner wrapper (script/owner/deploy.sh --phase 2 --fork-url, its CA checks included), the admin (impersonated)
 * wires PerksBucket once (make-wiring-batch.sh records the batch, the admin executes setStakingTarget, setBurnTarget), four accounts stake to tiers 0..3, the shipped indexer
 * applies the Staked events (handlers.ts setTier, audit rows with the block time), the chain clock moves past a reward
 * window that starts after the stakes, and the shipped runner (startRun/runToEnd) pays it.
 *
 * What the harness sets (fork only): spend is seeded (1,000 USDC per account, every mix 100% USDC so no Kyber swap
 * runs on a warped clock); the tier comes from the shipped minTiers over the staking audit rows and the owed amount
 * from the shipped owedFor, so the row proves the engine reads the tier from staking events. guardDeps.chainId = 99901
 * and the colon-free BullMQ job id, as in rewardrun.ts.
 *
 * The area keeps its state (the DB follows the chain) and warps the fork clock about a day: run it after every other
 * area. Once phase 2 is in .../deployments/31337-fork.json a second run reuses it (deploy.sh refuses a second phase 2).
 */
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { type Address, getAddress, type Hex, parseAbi, parseEventLogs } from 'viem';
import { rewardVaultAbi } from '../../../src/shared/abi';
import { BACKEND, FORK_DIR, readRecord, rpc } from '../lib';
import { bank, type Ctx, USDC } from './ctx';

const DAY = 86_400;
const HYVR_DECIMALS = 9;
const SUPPLY = 1_000_000_000n * 10n ** BigInt(HYVR_DECIMALS);
const SPEND = USDC(1000);

const erc20 = parseAbi([
  'function mint(address to, uint256 amount)',
  'function approve(address spender, uint256 amount) returns (bool)',
]);
const stakingAbi = parseAbi([
  'function stake(uint256 amount)',
  'function tierOf(address account) view returns (uint8)',
  'function thresholds() view returns (uint256 t1, uint256 t2, uint256 t3)',
]);
const perksAbi = parseAbi([
  'function setStakingTarget(address staking)',
  'function setBurnTarget(address burner)',
  'function stakingTarget() view returns (address)',
  'function burnTarget() view returns (address)',
]);
const splitterAbi = parseAbi(['function split()']);

function roles(): Record<string, string> {
  const out: Record<string, string> = {};
  const p = join(BACKEND, 'contracts', 'config', 'roles-31337.env');
  for (const m of readFileSync(p, 'utf8').matchAll(/^([A-Z_]+)=(0x[0-9a-fA-F]{40})$/gm))
    out[m[1] as string] = m[2] as string;
  return out;
}

function sh(cmd: string, args: string[], cwd: string, extra: Record<string, string> = {}): string {
  const r = spawnSync(cmd, args, { cwd, env: { ...process.env, ...extra }, encoding: 'utf8' });
  if (r.status !== 0)
    throw new Error(`${cmd} ${args.slice(0, 3).join(' ')} failed: ${(r.stderr || r.stdout).slice(-600)}`);
  return r.stdout;
}

type P2 = { staking: Address; burner: Address; hyvr: Address; deployed: boolean };

/** Phase 2 through the shipped owner wrapper, or the record's phase 2 when its code is on the fork. */
async function phase2(c: Ctx): Promise<P2> {
  const rec = readRecord() as unknown as {
    phase2?: { addresses?: Record<string, string>; args?: Record<string, string> };
  };
  const have = rec.phase2?.addresses?.hyvrStaking;
  if (have && (await c.client.getCode({ address: have as Address }))?.length) {
    return {
      staking: getAddress(have),
      burner: getAddress(rec.phase2?.addresses?.hyvrBurner as string),
      hyvr: getAddress(rec.phase2?.args?.hyvr as string),
      deployed: false,
    };
  }
  const deployer = roles().DEPLOYER as Address;
  const forge = `${process.env.HOME}/.foundry/bin/forge`;
  const out = sh(
    forge,
    [
      'create',
      'src/mocks/MockERC20.sol:MockERC20',
      '--rpc-url',
      c.url,
      '--unlocked',
      '--from',
      deployer,
      '--broadcast',
      '--constructor-args',
      'Hyvra',
      'HYVR',
      String(HYVR_DECIMALS),
    ],
    join(BACKEND, 'contracts'),
  );
  const hyvr = getAddress(out.match(/Deployed to: (0x[0-9a-fA-F]{40})/)?.[1] ?? '');
  await c.send(deployer, hyvr, erc20, 'mint', [deployer, SUPPLY]);
  sh(
    '/bin/bash',
    [
      'script/owner/deploy.sh',
      '--phase',
      '2',
      '--chain',
      '31337',
      '--fork-url',
      c.url,
      '--anvil-key-for-tests',
    ],
    join(BACKEND, 'contracts'),
    {
      HYVR_TOKEN: hyvr,
      HYVR_NAME: 'Hyvra',
      HYVR_SYMBOL: 'HYVR',
      HYVR_DECIMALS: String(HYVR_DECIMALS),
      ALLOW_EOA_ROLES: '1',
    },
  );
  const p2 = (
    readRecord() as unknown as {
      phase2: { addresses: Record<string, string> };
    }
  ).phase2.addresses;
  return {
    staking: getAddress(p2.hyvrStaking as string),
    burner: getAddress(p2.hyvrBurner as string),
    hyvr,
    deployed: true,
  };
}

export async function run(c: Ctx): Promise<void> {
  await c.check('phase2.tiered-reward-run', 'success', async () => {
    const p = await phase2(c);
    // the indexer registers the staking source only when STAKING_ADDRESS is set at config load (config is frozen)
    process.env.STAKING_ADDRESS = p.staking;
    const { config } = await import('../../../src/config');
    if (config.STAKING_ADDRESS?.toLowerCase() !== p.staking.toLowerCase())
      throw new Error('config loaded before phase 2: run --phase2 on its own (--only phase2)');

    // one wiring batch, set once: the shipped make-wiring-batch.sh writes the Safe batch and the record's "wiring"
    // block (verify-deploy.ts checks the chain against it), then the admin (impersonated) executes the two calls
    sh(
      '/bin/bash',
      [
        'script/owner/make-wiring-batch.sh',
        '--chain',
        '31337',
        '--fork',
        '--out',
        join(FORK_DIR, 'wiring-batch.json'),
      ],
      join(BACKEND, 'contracts'),
    );
    const perks = c.a.perksBucket as Address;
    const admin = c.role('admin');
    const zero = '0x0000000000000000000000000000000000000000';
    if ((await c.read<Address>(perks, perksAbi, 'stakingTarget')) === zero)
      await c.send(admin, perks, perksAbi, 'setStakingTarget', [p.staking]);
    if ((await c.read<Address>(perks, perksAbi, 'burnTarget')) === zero)
      await c.send(admin, perks, perksAbi, 'setBurnTarget', [p.burner]);
    const wired = (await c.read<Address>(perks, perksAbi, 'stakingTarget')).toLowerCase();
    if (wired !== p.staking.toLowerCase()) throw new Error(`stakingTarget ${wired}`);

    const { harness } = await import('./app');
    const h = await harness(c);
    const { db, schema, eq } = h;
    const { sql } = await import('drizzle-orm');
    const { runnerDeps } = await import('../../../src/modules/runner/steps');
    const { guardDeps } = await import('../../../src/modules/runner/guard');
    const { startRun, runToEnd, loadState, LOCK_KEY, deserResult } = await import(
      '../../../src/modules/runner/run'
    );
    const { computeCore, creditsBefore, minTiers } = await import('../../../src/modules/rewards/engine');
    const { rewardSettings, owedFor } = await import('../../../src/modules/rewards/tiers');
    const { getRedis } = await import('../../../src/lib/redis');
    const { enqueue } = await import('../../../src/lib/queue');

    // four stakers: tier 0 (no stake), 1, 2, 3 at the deployed thresholds (decimals read from the token)
    const [t1, t2, t3] = await c.read<readonly [bigint, bigint, bigint]>(p.staking, stakingAbi, 'thresholds');
    const deployer = roles().DEPLOYER as Address;
    type S = { accountId: string; address: Address; want: number };
    const stakers: S[] = [];
    for (const [i, amt] of [0n, t1, t2, t3].entries()) {
      const address = await c.fresh();
      const [row] = await db
        .insert(schema.accounts)
        .values({ address: address.toLowerCase() as Hex })
        .returning({ id: schema.accounts.id });
      if (amt > 0n) {
        await c.send(deployer, p.hyvr, erc20, 'mint', [address, amt]);
        await c.send(address, p.hyvr, erc20, 'approve', [p.staking, amt]);
        await c.send(address, p.staking, stakingAbi, 'stake', [amt]);
      }
      const onChain = Number(await c.read<number>(p.staking, stakingAbi, 'tierOf', [address]));
      if (onChain !== i) throw new Error(`staker ${i}: tierOf ${onChain}`);
      stakers.push({ accountId: row?.id as string, address, want: i });
    }
    await h.index();
    const dbTiers: number[] = [];
    for (const s of stakers) {
      const [a] = await db
        .select({ tier: schema.accounts.tier })
        .from(schema.accounts)
        .where(eq(schema.accounts.id, s.accountId));
      dbTiers.push(Number(a?.tier ?? 0));
    }
    if (dbTiers.join(',') !== '0,1,2,3') throw new Error(`indexed tiers ${dbTiers.join(',')}, want 0,1,2,3`);

    // a window that starts after the stakes (the engine counts the tier at the window start, minimum inside it)
    const stakedAt = Number(await c.now());
    const lastChain = (await runnerDeps.distributor()).lastEpoch;
    const [mx] = await db
      .select({ m: sql<number>`coalesce(max(${schema.epochs.epoch}), 0)` })
      .from(schema.epochs);
    const base = Math.max(lastChain, Number(mx?.m ?? 0));
    const start = (Math.floor(stakedAt / 3600) + 1) * 3600;
    rewardSettings.launchEpochStart = new Date((start - base * DAY) * 1000).toISOString();
    const end = start + DAY;

    // fees first (real FeeSplitter split, 80% to the vault), enough for the tiered demand
    const owedWant = stakers.map((s) => owedFor(SPEND, s.want as never));
    const demand = owedWant.reduce((x, y) => x + y, 0n);
    const feeUsdc = Number(demand / 10n ** 6n) * 2 + 10;
    const b = await bank(c, USDC(feeUsdc + 10));
    await c.transferUsdc(b, c.a.feeSplitter as Address, USDC(feeUsdc));
    await c.send(b, c.a.feeSplitter as Address, splitterAbi, 'split', []);

    await c.warp(end - Number(await c.now()) + 120);
    await rpc(c.url, 'evm_mine', []);

    const savedGuard = { ...guardDeps };
    const saved = { compute: runnerDeps.compute, now: runnerDeps.now, enqueue: runnerDeps.enqueue };
    guardDeps.chainId = () => 99901;
    runnerDeps.now = () => new Date((end + 60) * 1000);
    runnerDeps.enqueue = async (jobName: string, data: unknown) => {
      await enqueue('money', jobName, data, {
        jobId: `${jobName}-${JSON.stringify(data)}`.replaceAll(':', '-'),
      });
    };
    const seenTiers = new Map<string, number>();
    runnerDeps.compute = (async (w: { epoch: number; start: Date; end: Date }, pool: bigint) => {
      const credits = await creditsBefore(w.epoch);
      const tiers = await minTiers(
        stakers.map((s) => s.address),
        w as never,
      );
      const values = stakers.map((s) => {
        const tier = tiers.get(s.address.toLowerCase()) ?? 0;
        seenTiers.set(s.accountId, tier);
        return {
          accountId: s.accountId,
          address: s.address.toLowerCase() as Address,
          spendMicros: SPEND,
          tier,
          owedMicros: owedFor(SPEND, tier as never),
          linked: false,
          creditMicros: credits.get(s.accountId) ?? 0n,
        };
      });
      const mixes = new Map(stakers.map((s) => [s.accountId, { USDC: 100 }]));
      return {
        window: w,
        ...computeCore(values as never, mixes as never, pool, rewardSettings.maxPerRunMicros),
      };
    }) as never;
    try {
      await getRedis().del(LOCK_KEY);
      await h.index();
      const { epoch } = await startRun({ now: runnerDeps.now() });
      const last = await runToEnd(epoch);
      const s = await loadState(epoch);
      const res = s?.result ? deserResult(s.result) : null;
      const leaves = await db.select().from(schema.rewardLeaves).where(eq(schema.rewardLeaves.epoch, epoch));
      const logs = await c.client.getLogs({
        address: c.a.rewardVault as Address,
        fromBlock: 0n,
        toBlock: 'latest',
      });
      const draws = (
        parseEventLogs({
          abi: rewardVaultAbi as never,
          logs,
          eventName: 'Draw' as never,
        }) as unknown as Array<{
          args: { epoch: bigint; amount: bigint };
          transactionHash: Hex;
        }>
      ).filter((e) => Number(e.args.epoch) === epoch);
      const problems: string[] = [];
      if (!(last === 'published' || last === 'hypercore_handed_off')) problems.push(`run ended at ${last}`);
      const per: string[] = [];
      for (const [i, st] of stakers.entries()) {
        const leaf = leaves
          .filter((l) => l.accountId === st.accountId)
          .reduce((x, l) => x + BigInt(l.usd), 0n);
        const want = owedWant[i] as bigint;
        per.push(`tier ${seenTiers.get(st.accountId)} ${leaf}`);
        if (seenTiers.get(st.accountId) !== st.want)
          problems.push(`engine read tier ${seenTiers.get(st.accountId)} for staker ${st.want}`);
        if (leaf !== want) problems.push(`tier ${st.want} leaf ${leaf}, want ${want}`);
      }
      const leafUsd = leaves.reduce((x, l) => x + BigInt(l.usd), 0n);
      const drawn = draws.reduce((x, e) => x + e.args.amount, 0n);
      const routeUsdc = (res?.routeTotals as Record<string, bigint> | undefined)?.['elysium:USDC'] ?? 0n;
      if (leafUsd !== demand) problems.push(`leaves ${leafUsd} != demand ${demand}`);
      if (drawn !== leafUsd) problems.push(`Draw ${drawn} != leaves ${leafUsd}`);
      if (routeUsdc !== leafUsd) problems.push(`route total ${routeUsdc} != leaves ${leafUsd}`);
      const mult = (owedWant[3] as bigint) > (owedWant[0] as bigint);
      if (!mult) problems.push('tier 3 is not paid more than tier 0');
      if (problems.length) throw new Error(problems.join('; '));
      return {
        ...(draws[0] ? { tx: draws[0].transactionHash } : {}),
        note: `phase 2 ${p.deployed ? 'deployed through deploy.sh --phase 2 --fork-url' : 'reused from the record'} (HYVR ${HYVR_DECIMALS} decimals, staking ${p.staking}); PerksBucket wired once; tierOf 0..3 on chain, indexed tiers ${dbTiers.join(',')}; epoch ${epoch} window starts after the stakes; engine tiers via minTiers, spend ${SPEND} each: ${per.join(', ')}; leaves ${leafUsd} = Draw ${drawn} = elysium:USDC route total ${routeUsdc} = demand (to the micro); run ended ${last}.`,
      };
    } finally {
      Object.assign(guardDeps, savedGuard);
      Object.assign(runnerDeps, saved);
    }
  });
}
