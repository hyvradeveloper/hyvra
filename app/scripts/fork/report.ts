/**
 * Todo 20c: merges every area's rows (.fork/rows/<area>.json, written by exercise.ts) into
 * docs/reports/fork-run-<date>.md and .html (docs/ is the private docs folder next to the repo).
 *   bun run scripts/fork/report.ts [--date YYYY-MM-DD] [--out <dir>]
 * Result line: "**Result:** N/M passed, K known bugs". A failed row is a known bug when its note names a BUG or a
 * FINDING (a defect with file:line); any other failed row counts as failed but unexplained.
 */
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Row } from './exercise/ctx';
import { BACKEND, FORK_DIR } from './lib';

const ORDER = [
  'account',
  'escrow',
  'policy',
  'splitter',
  'vault',
  'distributor',
  'registries',
  'dos',
  'statements',
  'pay',
  'reward-run',
  'delivery',
  'keeper',
  'risk',
  'status',
  'api-reload',
];

const esc = (s: string) => s.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
const cell = (s: unknown) =>
  String(s ?? '')
    .replaceAll('|', '\\|')
    .replaceAll('\n', ' ');
export const isKnownBug = (r: Row) => r.status === 'fail' && /\b(BUG|FINDING)\b/.test(`${r.note ?? ''}`);

export function loadRows(dir = join(FORK_DIR, 'rows')): Row[] {
  if (!existsSync(dir)) return [];
  const files = readdirSync(dir).filter((f) => f.endsWith('.json'));
  const areas = files.map((f) => f.replace(/\.json$/, ''));
  areas.sort((a, b) => (ORDER.indexOf(a) + 1 || 99) - (ORDER.indexOf(b) + 1 || 99));
  return areas.flatMap((a) => JSON.parse(readFileSync(join(dir, `${a}.json`), 'utf8')) as Row[]);
}

export function render(rows: Row[], date: string, forkBlock: string) {
  const pass = rows.filter((r) => r.status === 'pass').length;
  const bugs = rows.filter(isKnownBug);
  const other = rows.filter((r) => r.status === 'fail' && !isKnownBug(r));
  const result = `**Result:** ${pass}/${rows.length} passed, ${bugs.length} known bugs${other.length ? `, ${other.length} unexplained failures` : ''}`;
  const areas = [...new Set(rows.map((r) => r.area))];
  const md: string[] = [
    `# Fork run ${date}: every transaction on an Elysium fork (todo 20)`,
    '',
    result,
    '',
    `Fork: anvil chain 31337 forked from Elysium 99901 at block ${forkBlock} (real USDC, WHYPE, kHYPE, Kyber pools); HyperEVM fork 31338 for the same-address test. Rows: backend/.fork/rows/<area>.json.`,
    '',
    '## By area',
    '',
    '| Area | Passed |',
    '|---|---|',
    ...areas.map((a) => {
      const rs = rows.filter((r) => r.area === a);
      return `| ${a} | ${rs.filter((r) => r.status === 'pass').length}/${rs.length} |`;
    }),
    '',
    '## Rows',
    '',
    '| Area | Row | Kind | Status | Tx | Gas | Revert | API view | Note |',
    '|---|---|---|---|---|---|---|---|---|',
    ...rows.map(
      (r) =>
        `| ${r.area} | ${cell(r.name)} | ${r.kind} | ${r.status.toUpperCase()} | ${cell(r.tx)} | ${cell(r.gasUsed)} | ${cell(r.revert)} | ${cell(r.apiView)} | ${cell(r.note)} |`,
    ),
    '',
    '## Bugs found',
    '',
    ...(bugs.length + other.length === 0
      ? ['None.']
      : [...bugs, ...other].map(
          (r, i) =>
            `${i + 1}. \`${r.area}/${r.name}\`${r.tx ? ` (tx ${r.tx})` : ''}: ${r.revert ? `${r.revert}. ` : ''}${r.note ?? ''}`,
        )),
    '',
  ];
  const html = `<!doctype html><meta charset="utf-8"><title>Fork run ${date}</title>
<style>body{font:14px system-ui;margin:2em}table{border-collapse:collapse}td,th{border:1px solid #ccc;padding:4px 6px;vertical-align:top;font-size:12px}.pass{color:#060}.fail{color:#b00;font-weight:600}</style>
<h1>Fork run ${date}</h1><p><b>${esc(result.replaceAll('**', ''))}</b></p><p>Forked at block ${esc(forkBlock)}.</p>
<table><tr><th>Area</th><th>Row</th><th>Kind</th><th>Status</th><th>Tx</th><th>Gas</th><th>Revert</th><th>API view</th><th>Note</th></tr>
${rows
  .map(
    (r) =>
      `<tr><td>${esc(r.area)}</td><td>${esc(r.name)}</td><td>${r.kind}</td><td class="${r.status}">${r.status.toUpperCase()}</td><td>${esc(String(r.tx ?? ''))}</td><td>${esc(String(r.gasUsed ?? ''))}</td><td>${esc(r.revert ?? '')}</td><td>${esc(r.apiView ?? '')}</td><td>${esc(r.note ?? '')}</td></tr>`,
  )
  .join('\n')}
</table>`;
  return { md: md.join('\n'), html, result, bugs: bugs.length, failed: bugs.length + other.length };
}

export function main(argv: string[]): number {
  let date = new Date().toISOString().slice(0, 10);
  let out = join(BACKEND, '..', 'docs', 'reports');
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--date') date = argv[++i] ?? date;
    else if (argv[i] === '--out') out = argv[++i] ?? out;
    else throw new Error(`bad argument ${argv[i]}`);
  }
  const rows = loadRows();
  if (rows.length === 0) throw new Error('no rows in .fork/rows: run exercise.ts first');
  const fb = join(FORK_DIR, 'steps', 'fork-block.done');
  const forkBlock = existsSync(fb) ? readFileSync(fb, 'utf8').trim() : 'unknown';
  const r = render(rows, date, forkBlock);
  mkdirSync(out, { recursive: true });
  writeFileSync(join(out, `fork-run-${date}.md`), r.md);
  writeFileSync(join(out, `fork-run-${date}.html`), r.html);
  console.log(`${r.result}\nwrote ${join(out, `fork-run-${date}.md`)} and .html`);
  return 0;
}

if (import.meta.main) process.exit(main(process.argv.slice(2)));
