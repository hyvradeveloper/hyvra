// Todo 22 entry point; the code lives in app/scripts/testnet/smoke.ts (typechecked, resolves app/node_modules).
// Run from backend/: bun run scripts/testnet/smoke.ts [--resume]
const m = (await import('../../app/scripts/testnet/smoke.ts')) as { main: (args: string[]) => Promise<number> };
process.exit(
  await m.main(process.argv.slice(2)).catch((e: unknown) => {
    console.error(e instanceof Error ? e.message : e);
    return 1;
  }),
);
