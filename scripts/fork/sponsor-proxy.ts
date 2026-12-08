// Todo 20a entry point; the code lives in app/scripts/fork/sponsor-proxy.ts (so it resolves app/node_modules and is typechecked).
// Run from backend/: bun run scripts/fork/sponsor-proxy.ts ...
const m = (await import('../../app/scripts/fork/sponsor-proxy.ts')) as { main?: (args: string[]) => Promise<void> };
if (m.main) await m.main(process.argv.slice(2));
