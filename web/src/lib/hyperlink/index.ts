/** Hyperliquid address link: sign the server's EIP-712 challenge in the injected wallet, from that address. */
import { CHAIN_ID } from "@/lib/api/origin";
import type { Hex, LinkTypedData } from "@/lib/api/types";

type Eip1193 = { request(a: { method: string; params?: unknown[] }): Promise<unknown> };
const wallet = (): Eip1193 => {
  const w = (globalThis as { ethereum?: Eip1193 }).ethereum;
  if (!w) throw new LinkError("NO_WALLET");
  return w;
};

export class LinkError extends Error {
  constructor(public code: "NO_WALLET" | "CHAIN_MISMATCH" | "WRONG_SIGNER" | "WALLET_NETWORK") { super(code); }
}

/** Refuses a challenge whose domain is for another chain, or a wallet on another network. */
export async function signLink(challenge: LinkTypedData): Promise<Hex> {
  if (challenge.domain.chainId !== CHAIN_ID) throw new LinkError("CHAIN_MISMATCH");
  const w = wallet();
  const walletChain = Number(await w.request({ method: "eth_chainId" }));
  if (walletChain !== CHAIN_ID) throw new LinkError("WALLET_NETWORK");
  const accounts = (await w.request({ method: "eth_requestAccounts" })) as string[];
  const want = challenge.message.hyperAddress.toLowerCase();
  if (!accounts.some((a) => a.toLowerCase() === want)) throw new LinkError("WRONG_SIGNER");
  const typed = { ...challenge, types: { EIP712Domain: [{ name: "name", type: "string" }, { name: "version", type: "string" }, { name: "chainId", type: "uint256" }, { name: "verifyingContract", type: "address" }], ...challenge.types } };
  const sig = (await w.request({ method: "eth_signTypedData_v4", params: [challenge.message.hyperAddress, JSON.stringify(typed)] })) as Hex;
  return sig;
}
