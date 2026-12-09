/**
 * One shared tier config (crypto-token-utility #2): contracts/config/tiers.json is the only place a tier number is
 * decided. Every other copy is generated from it:
 *   - contracts/config/<chainId>.json   staking.tiersBpsOfSupply (read by DeployConfig.sol, sets HYVRStaking t1..t3)
 *   - app/src/config.ts                 REWARD_TIER_MULTIPLIER_BPS and REWARD_MIX_SLOTS defaults
 *   - contracts/test/fork/Phase2Rehearsal.t.sol   multBps (the rehearsal's mirror of the multipliers)
 * The web shows the tier the server returns and holds no threshold. The gate itself is HYVRStaking.tierOf, a view.
 *
 *   bun run scripts/gen-tier-copies.ts            # rewrite the copies
 *   bun run scripts/gen-tier-copies.ts --check    # exit 1 if any copy differs from tiers.json
 *   [--root <repo dir>]                           # tests only
 */
import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

export type Tiers = { tiersBpsOfSupply: number[]; rewardMultiplierBps: number[]; mixSlots: number[] };

const nums = (s: string) =>
  s
    .replace(/uint\d+\(/g, '')
    .split(/[^0-9_]+/)
    .filter(Boolean)
    .map((p) => Number.parseInt(p.replaceAll('_', ''), 10));
const solNum = (n: number) => (n >= 10_000 ? n.toLocaleString('en-US').replaceAll(',', '_') : String(n));

type Copy = {
  rel: string;
  label: string;
  re: RegExp; // group 1 = prefix kept, group 2 = the values
  pick: (t: Tiers) => number[];
  render: (v: number[]) => string;
};

export function readTiers(root: string): Tiers {
  const t = JSON.parse(readFileSync(join(root, 'contracts', 'config', 'tiers.json'), 'utf8')) as Tiers;
  const ok = (a: unknown, n: number) =>
    Array.isArray(a) && a.length === n && a.every((x) => Number.isInteger(x) && x > 0);
  if (!ok(t.tiersBpsOfSupply, 3) || !ok(t.rewardMultiplierBps, 4) || !ok(t.mixSlots, 4)) {
    throw new Error(
      'tiers.json: tiersBpsOfSupply needs 3, rewardMultiplierBps and mixSlots 4 positive integers',
    );
  }
  const [a, b, c] = t.tiersBpsOfSupply as [number, number, number];
  if (!(a < b && b < c)) throw new Error('tiers.json: tiersBpsOfSupply must increase');
  return t;
}

export function copies(root: string): Copy[] {
  const chainConfigs = readdirSync(join(root, 'contracts', 'config'))
    .filter((f) => /^\d+\.json$/.test(f))
    .sort();
  return [
    ...chainConfigs.map(
      (f): Copy => ({
        rel: `contracts/config/${f}`,
        label: 'staking.tiersBpsOfSupply',
        re: /("tiersBpsOfSupply":\s*)(\[[^\]]*\])/,
        pick: (t) => t.tiersBpsOfSupply,
        render: (v) => `[${v.join(', ')}]`,
      }),
    ),
    {
      rel: 'app/src/config.ts',
      label: 'REWARD_TIER_MULTIPLIER_BPS default',
      re: /(REWARD_TIER_MULTIPLIER_BPS: z[\s\S]*?\.default\()('[^']*')/,
      pick: (t) => t.rewardMultiplierBps,
      render: (v) => `'${v.join(',')}'`,
    },
    {
      rel: 'app/src/config.ts',
      label: 'REWARD_MIX_SLOTS default',
      re: /(REWARD_MIX_SLOTS: z[\s\S]*?\.default\()('[^']*')/,
      pick: (t) => t.mixSlots,
      render: (v) => `'${v.join(',')}'`,
    },
    {
      rel: 'contracts/test/fork/Phase2Rehearsal.t.sol',
      label: 'multBps',
      re: /(uint256\[4\] internal multBps = )(\[[^\]]*\])/,
      pick: (t) => t.rewardMultiplierBps,
      render: (v) => `[uint256(${solNum(v[0] as number)}), ${v.slice(1).map(solNum).join(', ')}]`,
    },
  ];
}

export type Diff = { rel: string; label: string; want: number[]; got: number[] | null };

/** Every copy that differs from tiers.json (got null = the pattern is gone: a test must notice, never skip). */
export function check(root: string): Diff[] {
  const t = readTiers(root);
  const out: Diff[] = [];
  for (const c of copies(root)) {
    const m = readFileSync(join(root, c.rel), 'utf8').match(c.re);
    const want = c.pick(t);
    const got = m ? nums(m[2] as string) : null;
    if (!got || got.join(',') !== want.join(',')) out.push({ rel: c.rel, label: c.label, want, got });
  }
  return out;
}

/** Rewrites only the copies that differ; returns them. */
export function write(root: string): Diff[] {
  const diffs = check(root);
  const t = readTiers(root);
  for (const d of diffs) {
    if (!d.got) throw new Error(`${d.rel}: ${d.label} not found; fix the file or this script`);
    const c = copies(root).find((x) => x.rel === d.rel && x.label === d.label) as Copy;
    const p = join(root, c.rel);
    writeFileSync(
      p,
      readFileSync(p, 'utf8').replace(c.re, (_m, pre: string) => pre + c.render(c.pick(t))),
    );
  }
  return diffs;
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  const i = args.indexOf('--root');
  const root = i >= 0 ? resolve(args[i + 1] as string) : resolve(import.meta.dir, '..', '..');
  const diffs = args.includes('--check') ? check(root) : write(root);
  for (const d of diffs)
    console.log(`${d.rel} ${d.label}: ${d.got?.join(',') ?? 'missing'} -> ${d.want.join(',')}`);
  if (args.includes('--check') && diffs.length) process.exit(1);
  console.log(
    diffs.length ? `rewrote ${diffs.length} copies` : 'tier copies match contracts/config/tiers.json',
  );
}
