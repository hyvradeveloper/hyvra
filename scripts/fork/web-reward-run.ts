// Todo 21 entry point; the code lives in app/scripts/fork/web-reward-run.ts (so it resolves app/node_modules and is typechecked).
// Run from backend/: bun --env-file=.fork/backend.env.fork run scripts/fork/web-reward-run.ts <account address> <spend USDC>
await import("../../app/scripts/fork/web-reward-run.ts");
