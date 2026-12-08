// Todo 23b entry point; the code lives in app/scripts/shutdown/export-leaves.ts (so it resolves app/node_modules and is typechecked).
// Run from backend/: bun run scripts/shutdown/export-leaves.ts [args]
const m = (await import('../../app/scripts/shutdown/export-leaves.ts')) as { main?: (args: string[]) => Promise<number> };
if (m.main) process.exit(await m.main(process.argv.slice(2)));
