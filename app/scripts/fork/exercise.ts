/**
 * Todo 20: every transaction exercised on the Elysium fork (20b: on-chain areas; 20c adds the service areas).
 *   bun run scripts/fork/exercise.ts [--only <area>[,<area>]] [--resume] [--keep-state]
 *   areas (20b): account escrow policy splitter vault distributor registries dos
 *   areas (20c): reward-run delivery api-reload keeper risk pay statements status
 *   area (23c): phase2 (--phase2 = --only phase2; not in the default list: it deploys phase 2 into the fork record
 *   and warps the clock about a day, so it runs last and on its own)
 * Writes .fork/rows/<area>.json (report.ts, 20c, merges them). Each on-chain area runs inside an anvil snapshot and is
 * reverted afterwards (warps, day caps and epochs never leak into the next area or into 20c), unless --keep-state.
 * The worker (filler, refunder, keeper, indexer) is stopped for the run so it cannot race the rows; up.sh restarts it.
 * Fork only: refuses anything but the local 31337 anvil.
 */
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { Ctx } from './exercise/ctx';
import { BACKEND, FORK_DIR, rpc } from './lib';

export const AREAS_20B = [
  'account',
  'escrow',
  'splitter',
  'vault',
  'distributor',
  'registries',
  'dos',
  'policy',
] as const;
/**
 * 20c: service flows through the API. Order matters: statements and pay read rows dated by chain time against the
 * wall clock, and the reward run needs the fork clock un-warped (Kyber/RFQ, F28), so every area that warps (the
 * reward run's veto window at its end, api-reload's 15-min refund) comes after them.
 */
export const AREAS_20C = [
  'statements',
  'pay',
  'reward-run',
  'delivery',
  'keeper',
  'risk',
  'status',
  'api-reload',
] as const;
/** Areas that keep their chain state (their rows are read later, e.g. the passkey account 20c reuses). */
// 20c areas keep their state: the indexer's cursor and the DB follow the chain, so an evm_revert would split them
const KEEP = new Set<string>(['account', 'phase2', ...AREAS_20C]);

type Runner = (c: Ctx) => Promise<void>;
async function runnerFor(area: string): Promise<Runner> {
  switch (area) {
    case 'escrow':
      return (await import('./exercise/escrow')).run;
    case 'splitter':
    case 'vault':
    case 'distributor': {
      const m = await import('./exercise/money');
      return area === 'splitter' ? m.splitter : area === 'vault' ? m.vault : m.distributor;
    }
    case 'registries':
      return (await import('./exercise/registries')).run;
    case 'account':
      return (await import('./exercise/account')).run;
    case 'policy':
      return (await import('./exercise/policy')).run;
    case 'dos':
      return (await import('./exercise/dos')).run;
    case 'api-reload':
      return (await import('./exercise/services')).apiReload;
    case 'keeper':
      return (await import('./exercise/services')).keeper;
    case 'risk':
      return (await import('./exercise/services')).risk;
    case 'pay':
      return (await import('./exercise/services')).pay;
    case 'statements':
      return (await import('./exercise/services')).statementsArea;
    case 'status':
      return (await import('./exercise/services')).status;
    case 'reward-run':
      return (await import('./exercise/rewardrun')).rewardRun;
    case 'delivery':
      return (await import('./exercise/rewardrun')).delivery;
    case 'phase2':
      return (await import('./exercise/phase2')).run;
    default:
      throw new Error(`unknown area ${area}`);
  }
}

function forkSh(cmd: string): void {
  const r = spawnSync('/bin/bash', ['-c', `. scripts/fork/lib/common.sh && ${cmd}`], {
    cwd: BACKEND,
    stdio: 'inherit',
    env: process.env,
  });
  if (r.status !== 0) throw new Error(`${cmd} failed`);
}

/**
 * After an evm_revert the hot keys' on-chain nonces go back, but the app keeper remembers its last nonce in Redis
 * (lib/keeper.ts, "never below last sent + 1", 300 s TTL): drop the fork's queued txs and those keys (Redis db
 * FORK_REDIS_DB only, key by key; never FLUSHDB) so the next keeper tx uses the chain nonce.
 */
async function afterRevert(url: string): Promise<void> {
  await rpc(url, 'anvil_dropAllTransactions', []);
  const db = process.env.FORK_REDIS_DB ?? '';
  if (!/^\d+$/.test(db)) throw new Error('FORK_REDIS_DB is not set');
  spawnSync(
    '/bin/bash',
    [
      '-c',
      `redis-cli -n ${db} --scan --pattern '*keeper:last-nonce' | while read -r k; do redis-cli -n ${db} del "$k" >/dev/null; done`,
    ],
    { stdio: 'ignore' },
  );
}

export async function main(argv: string[]): Promise<number> {
  let only: string[] = [...AREAS_20B, ...AREAS_20C];
  let resume = false;
  let keepState = false;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--only') only = (argv[++i] ?? '').split(',').filter(Boolean);
    else if (a === '--phase2') only = ['phase2'];
    else if (a === '--resume') resume = true;
    else if (a === '--keep-state') keepState = true;
    else throw new Error(`bad argument ${a}`);
  }
  await Ctx.ready();
  forkSh('stop_one worker');
  // instant mining for the run (thousands of rows' txs); interval mining (block-time 1, as up.sh starts it) after
  const url = new Ctx('setup').url;
  await afterRevert(url);
  await rpc(url, 'evm_setIntervalMining', [0]);
  await rpc(url, 'evm_setAutomine', [true]);
  let failed = 0;
  let total = 0;
  try {
    for (const area of only) {
      if (resume && existsSync(join(FORK_DIR, 'rows', `${area}.json`))) {
        console.log(`skip: ${area} rows exist (--resume)`);
        continue;
      }
      const c = new Ctx(area);
      const snap = keepState || KEEP.has(area) ? null : await c.snapshot();
      try {
        await (await runnerFor(area))(c);
      } catch (err) {
        c.add({
          name: `${area}.harness`,
          kind: 'success',
          status: 'fail',
          note: (err as Error).message.slice(0, 400),
        });
      } finally {
        if (snap) {
          await c.revertTo(snap);
          await afterRevert(c.url);
        }
      }
      console.log(`rows: ${c.save()}`);
      total += c.rows.length;
      failed += c.rows.filter((r) => r.status === 'fail').length;
    }
  } finally {
    await rpc(url, 'evm_setIntervalMining', [1]);
    console.log('restarting the worker through up.sh');
    spawnSync('/bin/bash', ['scripts/fork/up.sh'], { cwd: BACKEND, stdio: 'ignore', env: process.env });
  }
  console.log(`**Result:** ${total - failed}/${total} passed`);
  return failed === 0 ? 0 : 1;
}

if (import.meta.main) process.exit(await main(process.argv.slice(2)));
