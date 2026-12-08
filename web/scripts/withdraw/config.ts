/**
 * Todo 23 R10: writes web/public/withdraw/config.json (or --out) from a deployment record, so the withdraw page reads
 * the same addresses the contracts were deployed at (GEN-8).
 *   bun run scripts/withdraw/config.ts --record ../app/deployments/99901.json --rpc <public rpc> --bundler <url>
 *     [--paymaster <url> | --no-sponsor] [--fund-routes <url>] [--precompile true|false] [--out <file>]
 * Mainnet: run after the deploy, from the 99901 record (runbook 23 B.3). Never committed for a fork or anvil record.
 */
import { readFileSync, writeFileSync } from "node:fs";
import { getAddress } from "viem";
import type { WithdrawConfig } from "./withdraw";

export function buildConfig(record: Record<string, unknown>, o: Record<string, string>): WithdrawConfig {
  const p1 = record.phase1 as { addresses: Record<string, string>; args: Record<string, string> };
  const deployBlock = Number(record.deployBlock ?? 0);
  if (!p1?.addresses?.reloadEscrow) throw new Error("record has no phase 1 addresses");
  if (!o.rpc || !o.bundler) throw new Error("--rpc and --bundler are required");
  return {
    chainId: Number(record.chainId),
    rpcUrl: o.rpc,
    bundlerUrl: o.bundler,
    paymasterUrl: o["no-sponsor"] === "true" ? null : (o.paymaster ?? null),
    usdc: getAddress(p1.args.usdc as string),
    reloadEscrow: getAddress(p1.addresses.reloadEscrow),
    rewardDistributor: getAddress(p1.addresses.rewardDistributor as string),
    deployBlock,
    usePrecompile: (o.precompile ?? "true") === "true",
    fundRoutesUrl: o["fund-routes"] ?? "/dashboard/",
  };
}

if ((import.meta as { main?: boolean }).main) {
  const o: Record<string, string> = {};
  const a = process.argv.slice(2);
  for (let i = 0; i < a.length; i++) {
    const k = (a[i] as string).replace(/^--/, "");
    if (k === "no-sponsor") o[k] = "true";
    else o[k] = a[++i] ?? "";
  }
  const record = JSON.parse(readFileSync(o.record ?? "", "utf8"));
  const out = o.out ?? new URL("../../public/withdraw/config.json", import.meta.url).pathname;
  writeFileSync(out, `${JSON.stringify(buildConfig(record, o), null, 2)}\n`);
  console.log(`wrote ${out}`);
}
