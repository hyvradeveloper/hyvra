/**
 * Where the API lives and which chain the signatures are for.
 * Production calls https://api.get-hyvra.com directly (NEXT_PUBLIC_API_ORIGIN; a Vercel production build refuses it
 * empty). Empty origin = same origin under /api, for a local dev proxy only: vercel.json has no rewrite (F25).
 */
import { publicEnv } from "@/env";

export const API_ORIGIN: string = publicEnv.NEXT_PUBLIC_API_ORIGIN ?? "";
/** 99901 prod, 99801 testnet, 31337 fork. */
export const CHAIN_ID: number = publicEnv.NEXT_PUBLIC_CHAIN_ID;
/** The API serves tRPC at /trpc; with no origin set, /api/trpc (a local dev proxy only). */
export const TRPC_BASE: string = API_ORIGIN ? `${API_ORIGIN}/trpc` : "/api/trpc";
/** A plain (non-tRPC) API path such as the epoch leaves file; with no origin set, under /api (local dev proxy only). */
export const apiUrl = (path: string): string => `${API_ORIGIN || "/api"}${path}`;
