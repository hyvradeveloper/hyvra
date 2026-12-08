/**
 * Responses in the exact shape the real API routers return (app/src/modules/**, BACKLOG 38). Each is checked against
 * the site's types at compile time (`satisfies`), so a rename on either side breaks `bun run typecheck`.
 */
import type { AccountGet, FundRoute, HyperBuilt, LinkTypedData, PayLookup, StatementRow, StatusPublic } from "@/lib/api/types";

const ADDR = "0x1111111111111111111111111111111111111111" as const;
const HASH = ("0x" + "34".repeat(32)) as `0x${string}`;

export const recordedAccountGet = {
  address: ADDR, number: "10000428", tier: 0, frozen: false,
  balances: {
    USDC: { asset: "USDC", chainId: 31337, raw: "125000000", decimals: 6 },
    HYPE: { asset: "HYPE", chainId: 31337, raw: "2500000000000000000", decimals: 18 },
  },
} satisfies AccountGet;

export const recordedFundRoutes = [
  { id: "usdc_address", available: true, address: ADDR, etaSec: 1 },
  { id: "hyperevm_usdc_relay", available: true, url: "https://relay.example/x", etaSec: 5 },
  { id: "swap_hype", asset: "HYPE", available: true, etaSec: 2 },
  { id: "swap_khype", asset: "kHYPE", available: false, reason: "price_guard_stale" },
] satisfies FundRoute[];

export const recordedLookupFound = { number: "HYVRA-10001086", found: true, display: "0x1234…abcd" } satisfies PayLookup;
export const recordedLookupMissing = { number: "HYVRA-10001087", found: false } satisfies PayLookup;

export const recordedStatements = [
  { id: "fund_in:0xa1:0", date: "2026-12-01T15:00:00.000Z", title: "Funds added", category: "Funding", amount: { asset: "USDC", chainId: 31337, raw: "1000000", decimals: 6 }, status: "Completed", kind: "fund_in", ref: "0xa1:0" },
  { id: "reward_claim:7:HYPE", date: "2026-12-02T15:00:00.000Z", title: "Cashback", category: "Cashback", amount: { asset: "HYPE", chainId: 31337, raw: "420000000000000000", decimals: 18 }, status: "Claimable", kind: "reward_claim", ref: "7:HYPE" },
] satisfies StatementRow[];

export const recordedHyperBuilt = { prepId: "9b2f6d5e-0000-4000-8000-000000000001", userOp: { sender: ADDR, nonce: "0" }, hash: HASH } satisfies HyperBuilt;

export const recordedLinkChallenge = {
  domain: { name: "HyvraHyperAddressRegistry", version: "1", chainId: 31337, verifyingContract: "0x00000000000000000000000000000000000a11ce" },
  types: { LinkHyperAddress: [{ name: "account", type: "address" }, { name: "hyperAddress", type: "address" }, { name: "nonce", type: "uint256" }] },
  primaryType: "LinkHyperAddress",
  message: { account: ADDR, hyperAddress: "0x4444444444444444444444444444444444444444", nonce: "9" },
} satisfies LinkTypedData;

export const recordedStatus = {
  program: { active: "primary", bin: "IZI", note: "" },
  floats: [{ chain: "elysium", asset: "USDC", balance: "5000000000", at: "2026-12-08T12:00:00.000Z" }, { chain: "elysium", asset: "HYPE", balance: "3000000000000000000", at: "2026-12-08T12:00:00.000Z" }],
  pool: { vaultUsdc: "9000000000", at: "2026-12-08T12:00:00.000Z" },
  lastRun: { epoch: 7, status: "posted", postedTx: "0xdeadbeef", leavesUrl: "/v1/epochs/7/leaves.json" },
  escrow: { openOrders: 3, openUsdc: "60000000", at: "2026-12-08T12:00:00.000Z" },
  caps: { perReload: "250000000", perAccountDay: "250000000", globalDay: "5000000000", globalDayLeft: "4500000000" },
  sponsor: { leftToday: "4000000" },
  token: { address: null },
  indexerLagSec: 2,
  generatedAt: "2026-12-08T12:00:05.000Z",
} satisfies StatusPublic;
