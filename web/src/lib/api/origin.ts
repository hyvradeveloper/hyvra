/**
 * Where the API lives and which chain the signatures are for.
 * Empty origin = same origin (production uses the vercel.json rewrite of /api/*).
 */
import { publicEnv } from "@/env";

export const API_ORIGIN: string = publicEnv.NEXT_PUBLIC_API_ORIGIN ?? "";
/** 99901 prod, 99801 testnet, 31337 fork. */
export const CHAIN_ID: number = publicEnv.NEXT_PUBLIC_CHAIN_ID;
/** The API serves tRPC at /trpc; the Vercel rewrite maps /api/:path* to it. */
export const TRPC_BASE: string = API_ORIGIN ? `${API_ORIGIN}/trpc` : "/api/trpc";
/** A plain (non-tRPC) API path such as the epoch leaves file: same origin goes through the /api rewrite. */
export const apiUrl = (path: string): string => `${API_ORIGIN || "/api"}${path}`;
