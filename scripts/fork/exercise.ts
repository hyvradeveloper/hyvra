// Todo 20 entry point; the code lives in app/scripts/fork/exercise.ts (so it resolves app/node_modules and is typechecked).
// Run from backend/: bun run scripts/fork/exercise.ts [--only <area>] [--resume] [--keep-state]
const m = (await import('../../app/scripts/fork/exercise.ts')) as { main?: (args: string[]) => Promise<number> };
if (m.main) process.exit(await m.main(process.argv.slice(2)));
