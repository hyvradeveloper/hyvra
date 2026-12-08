// Todo 22 entry point; the code lives in app/scripts/testnet/report.ts (typechecked, resolves app/node_modules).
// Run from backend/: bun run scripts/testnet/report.ts [--out <file>]
const m = (await import('../../app/scripts/testnet/report.ts')) as { main: (args: string[]) => number };
process.exit(m.main(process.argv.slice(2)));
