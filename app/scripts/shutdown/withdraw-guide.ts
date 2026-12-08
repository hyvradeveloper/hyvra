/**
 * Todo 23 R12: generates the public withdrawal guide docs/WITHDRAW.md from app/deployments/<chain>.json, so every
 * address in it is the deployed one (GEN-8, DOC-6). Never edit WITHDRAW.md by hand: re-run this.
 *   bun run scripts/shutdown/withdraw-guide.ts [--chain 99901] [--record <file>] [--out <file>] [--site <url>]
 * The site URL defaults to the SITE_URL env (the dashboard origin; the passkey only works there).
 */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';

const APP = resolve(import.meta.dir, '../..');
export const DEFAULT_OUT = resolve(APP, '../docs/WITHDRAW.md');

export type Record = {
  chainId: number;
  phase1: { addresses: { [k: string]: string }; args: { [k: string]: unknown } };
  phase2?: { addresses: { [k: string]: string }; args?: { [k: string]: unknown } };
};

const ADDR = /^0x[0-9a-fA-F]{40}$/;

/** Contracts the guide names, in order, with what each holds for a user. */
const CONTRACTS: Array<[key: string, phase: 'phase1' | 'phase2', label: string, role: string]> = [
  ['reloadEscrow', 'phase1', 'ReloadEscrow', 'open reload orders (refund after the 15 min deadline)'],
  ['rewardDistributor', 'phase1', 'RewardDistributor', 'posted reward leaves (claim with a proof)'],
  ['rewardVault', 'phase1', 'RewardVault', 'the reward pool (no user exit: paid out through runs)'],
  ['feeSplitter', 'phase1', 'FeeSplitter', 'fees in transit (no user balance)'],
  ['perksBucket', 'phase1', 'PerksBucket', 'held staking-perks and burn slices (no user balance)'],
  ['hyperAddressRegistry', 'phase1', 'HyperAddressRegistry', 'Hyperliquid links (no funds)'],
  ['numberRegistry', 'phase1', 'NumberRegistry', 'pay-a-user numbers (no funds)'],
  ['autoReloadPolicy', 'phase1', 'AutoReloadPolicy', 'auto-reload permissions (no funds)'],
  ['hyvrStaking', 'phase2', 'HYVRStaking', 'staked $HYVR (beginUnstake, then completeUnstake)'],
  ['hyvrBurner', 'phase2', 'HyvrBurner', 'burn slice in transit (no user balance)'],
];

export function sourcifyUrl(chainId: number, address: string): string {
  return `https://repo.sourcify.dev/${chainId}/${address}`;
}

/** Every address the guide may print, from the record (contracts and the USDC token). */
export function recordAddresses(r: Record): string[] {
  const out: string[] = [];
  for (const [key, phase] of CONTRACTS) {
    const a = r[phase]?.addresses?.[key];
    if (a) out.push(a);
  }
  const usdc = r.phase1.args.usdc;
  if (typeof usdc === 'string') out.push(usdc);
  return out;
}

export function renderGuide(r: Record, opts: { site: string; leavesUrl: string }): string {
  const c = r.chainId;
  const usdc = String(r.phase1.args.usdc ?? '');
  const timeout = Number(r.phase1.args.timeout ?? 900);
  const a = (phase: 'phase1' | 'phase2', key: string) => r[phase]?.addresses?.[key] ?? '';
  for (const [key, phase, label] of CONTRACTS) {
    const v = a(phase, key);
    if (phase === 'phase1' && !ADDR.test(v)) throw new Error(`record has no ${label} address`);
    if (v && !ADDR.test(v)) throw new Error(`record ${label} address is malformed`);
  }
  if (!ADDR.test(usdc)) throw new Error('record has no USDC address');
  const L: string[] = [];
  L.push('# Getting your money out of Hyvra');
  L.push('');
  L.push(
    `Generated from the deployment record for chain ${c} by \`scripts/shutdown/withdraw-guide.ts\`. Do not edit by hand.`,
  );
  L.push('');
  L.push(
    'Your balance is non-custodial: every place your money can sit has an exit you can use yourself, without the',
  );
  L.push(
    'Hyvra API or worker running. The easiest way is the withdraw page on the same site you signed up on',
  );
  L.push(`(${opts.site}/withdraw/), because your passkey only works on that site.`);
  L.push('');
  L.push('## Contracts');
  L.push('');
  L.push('| Contract | Address | Source (Sourcify) | Holds |');
  L.push('|---|---|---|---|');
  for (const [key, phase, label, role] of CONTRACTS) {
    const v = a(phase, key);
    if (!v) {
      L.push(`| ${label} | not deployed | | ${role} |`);
      continue;
    }
    L.push(`| ${label} | \`${v}\` | [source](${sourcifyUrl(c, v)}) | ${role} |`);
  }
  L.push(`| USDC (token) | \`${usdc}\` | [source](${sourcifyUrl(c, usdc)}) | your account's USDC balance |`);
  L.push('');
  L.push('## Where your money can be, and the way out');
  L.push('');
  L.push('| Place | Exit (exact call) | Who can call | Explorer Write tab? | Needs |');
  L.push('|---|---|---|---|---|');
  L.push(
    `| USDC in your Hyvra smart account | \`USDC.transfer(address to, uint256 amount)\` on \`${usdc}\`, sent as a UserOp from your account | you (passkey) | no: your account is a smart account signed by a passkey; use the withdraw page | your passkey, on ${opts.site} |`,
  );
  L.push(
    `| Open reload order | \`ReloadEscrow.refund(uint256 id)\` on \`${a('phase1', 'reloadEscrow')}\` | anyone, after the ${Math.round(timeout / 60)} min deadline; the USDC always goes back to the account that opened it | yes | any wallet with HYPE for gas, or the withdraw page |`,
  );
  L.push(
    `| Posted, unclaimed reward | \`RewardDistributor.claim(uint64 epoch, address account, address asset, uint256 amount, bytes32[] proof)\` on \`${a('phase1', 'rewardDistributor')}\` | anyone; the reward always goes to \`account\` | yes | your leaf and proof from the leaves files |`,
  );
  L.push(
    '| HyperCore delivery that failed | moved into a USDC reward leaf in the next run, then claim as above | anyone | yes | as above |',
  );
  L.push(
    '| Card balance | off chain, under the card program; ask support for a refund of the unused balance | the card supplier | no | support |',
  );
  if (a('phase2', 'hyvrStaking')) {
    L.push(
      `| Staked $HYVR | \`HYVRStaking.beginUnstake(uint256 amount)\`, then after the delay \`HYVRStaking.completeUnstake()\` on \`${a('phase2', 'hyvrStaking')}\` | you (the staker) | yes, from the wallet that staked | HYPE for gas |`,
    );
  }
  L.push('');
  L.push('## Refund an open reload order from the explorer');
  L.push('');
  L.push(
    `1. Open the ReloadEscrow contract \`${a('phase1', 'reloadEscrow')}\` on the Elysium explorer, Contract, Read.`,
  );
  L.push(
    '2. Call `orders(id)` with your order id; check `account` is your account and the order is still open.',
  );
  L.push(
    `3. Wait until ${Math.round(timeout / 60)} minutes after it was opened. Then go to Write, connect any wallet with a little HYPE for gas.`,
  );
  L.push(
    '4. Call `refund(id)`. The USDC goes back to the account that opened the order, whoever sends the call.',
  );
  L.push('');
  L.push('## Claim a reward from the explorer');
  L.push('');
  L.push(
    `1. Download the manifest: ${opts.leavesUrl}manifest.json. It lists every epoch, its file and its root.`,
  );
  L.push(
    `2. Open each epoch file (${opts.leavesUrl}<epoch>.json) and find the rows where \`account\` is your Hyvra account.`,
  );
  L.push(
    `3. Open the RewardDistributor \`${a('phase1', 'rewardDistributor')}\` on the explorer, Write, connect any wallet with HYPE for gas.`,
  );
  L.push(
    "4. Call `claim` with `epoch` = the file's `chainEpoch`, and `account`, `asset`, `amount`, `proof` from your row.",
  );
  L.push(
    '   The reward is sent to `account`, never to the wallet that sends the call. A second claim of the same leaf reverts.',
  );
  L.push('');
  L.push('## Gas after shutdown');
  L.push('');
  L.push(
    'Hyvra keeps sponsoring gas for withdrawals for 30 days after shutdown, inside the sponsor budget cap. After that,',
  );
  L.push(
    'or if sponsoring is off, your account needs a little HYPE on Elysium to pay for the withdrawal; the withdraw page',
  );
  L.push('says so and links the ways to fund it.');
  L.push('');
  return L.join('\n');
}

export async function main(argv: string[]): Promise<number> {
  let chain = '99901';
  let record = '';
  let out = DEFAULT_OUT;
  let site = process.env.SITE_URL ?? 'https://hyvra.example';
  for (let i = 0; i < argv.length; i++) {
    const k = argv[i];
    const v = argv[++i] ?? '';
    if (k === '--chain') chain = v;
    else if (k === '--record') record = resolve(v);
    else if (k === '--out') out = resolve(v);
    else if (k === '--site') site = v;
    else throw new Error(`bad argument ${k}`);
  }
  site = site.replace(/\/+$/, '');
  const file = record || resolve(APP, `deployments/${chain}.json`);
  const r = JSON.parse(readFileSync(file, 'utf8')) as Record;
  if (String(r.chainId) !== chain && !record)
    throw new Error(`record chainId ${r.chainId} differs from --chain ${chain}`);
  mkdirSync(dirname(out), { recursive: true });
  writeFileSync(out, renderGuide(r, { site, leavesUrl: `${site}/withdraw/leaves/` }));
  console.log(`wrote ${out} from ${file}`);
  return 0;
}

if (import.meta.main) process.exit(await main(process.argv.slice(2)));
