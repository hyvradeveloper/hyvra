// Todo 20a entry point; the code lives in app/scripts/fork/prep.ts (so it resolves app/node_modules and is typechecked).
// Run from backend/: bun run scripts/fork/prep.ts ...
const m = (await import('../../app/scripts/fork/prep.ts')) as { main?: (args: string[]) => Promise<void> };
if (m.main) await m.main(process.argv.slice(2));
