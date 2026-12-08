// Todo 20 report; the code lives in app/scripts/fork/report.ts (so it resolves app/node_modules and is typechecked).
// Run from backend/: bun run scripts/fork/report.ts [--date YYYY-MM-DD] [--out <dir>]
const m = (await import('../../app/scripts/fork/report.ts')) as { main?: (args: string[]) => number };
if (m.main) process.exit(m.main(process.argv.slice(2)));
