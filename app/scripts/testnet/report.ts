/**
 * Todo 22: writes docs/reports/testnet-run-<date>.md from the deployment record, the deploy broadcast file and the
 * smoke state: tx hashes with explorer links, gas per stage, the mocks used and the spec gates still open.
 *   bun run scripts/testnet/report.ts [--out <file>]     (from backend/; read-only, never signs)
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { BACKEND, CHAIN, EXPLORER, FORK, loadState, RPC, recordPath } from './lib';

type Rec = {
  chainId: number;
  deployBlock: number;
  commit: string;
  phase1: { addresses: Record<string, string>; args: Record<string, unknown> };
};
type Broadcast = {
  receipts?: { transactionHash: string; gasUsed: string; contractAddress?: string | null }[];
};

export function render(
  rec: Rec,
  bc: Broadcast | null,
  rows: ReturnType<typeof loadState>,
  date: string,
): string {
  const link = (h: string) =>
    FORK || !EXPLORER ? `\`${h}\`${FORK ? ' (fork)' : ''}` : `[${h.slice(0, 10)}...](${EXPLORER}/tx/${h})`;
  const out: string[] = [];
  out.push(
    `# Testnet run ${date}: Elysium ${CHAIN}${FORK ? ' (LOCAL FORK REHEARSAL, nothing broadcast)' : ''}`,
    '',
  );
  out.push(`RPC ${RPC}. Commit ${rec.commit}, deploy block ${rec.deployBlock}.`, '');
  out.push('## Contracts', '| Contract | Address |', '|---|---|');
  for (const [k, v] of Object.entries(rec.phase1.addresses))
    out.push(`| ${k} | ${FORK || !EXPLORER ? `\`${v}\`` : `[${v}](${EXPLORER}/address/${v})`} |`);
  const receipts = bc?.receipts ?? [];
  const gas = receipts.reduce((s, r) => s + Number(BigInt(r.gasUsed)), 0);
  out.push('', `## Deploy: ${receipts.length} transactions, ${gas} gas`);
  for (const r of receipts) out.push(`- ${link(r.transactionHash)} gas ${Number(BigInt(r.gasUsed))}`);
  out.push('', '## Smoke steps', '| Step | Status | Tx | Gas | Note |', '|---|---|---|---|---|');
  for (const r of rows?.rows ?? [])
    out.push(`| ${r.step} | ${r.status} | ${r.tx ? link(r.tx) : ''} | ${r.gas ?? ''} | ${r.note ?? ''} |`);
  if (!rows) out.push('| (smoke not run yet) | | | | |');
  out.push(
    '',
    '## Mocks used',
    '- USDC: MockUSDC (6 decimals), kHYPE: MockERC20 (18), Kyber router: MockKyberRouter (chain-facts F14, F35: none of them exist on 99801)',
  );
  out.push(
    '- Card supplier: izipay mock. HyperCore delivery: mock unless a funded testnet Hyperliquid account is set (owner item)',
  );
  out.push(
    '',
    '## Gates still open',
    '- Spec M8 "Testnet delivery + forced failure -> USDC leaf": open while delivery runs on the mock',
  );
  out.push(
    '- Spec M7 "Testnet run posts a root, claims work": closes when the reward-run step is in the smoke table above',
  );
  out.push('- Spec M10 passkeys on iOS and Android: needs a testnet site URL (owner list A4)');
  return `${out.join('\n')}\n`;
}

export function main(argv: string[]): number {
  const date = new Date().toISOString().slice(0, 10);
  const i = argv.indexOf('--out');
  const file =
    i >= 0
      ? (argv[i + 1] as string)
      : join(BACKEND, '..', 'docs/reports', `testnet-run-${date}${FORK ? '-fork' : ''}.md`);
  const rec = JSON.parse(readFileSync(recordPath(), 'utf8')) as Rec;
  const bcPath = join(BACKEND, 'contracts/broadcast/TestnetDeploy.s.sol', String(CHAIN), 'run-latest.json');
  const bc = existsSync(bcPath) ? (JSON.parse(readFileSync(bcPath, 'utf8')) as Broadcast) : null;
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, render(rec, bc, loadState(), date));
  console.log(`report: ${file}`);
  return 0;
}

if (import.meta.main) process.exit(main(process.argv.slice(2)));
