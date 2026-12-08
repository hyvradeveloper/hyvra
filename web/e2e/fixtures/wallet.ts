import { readFileSync } from "node:fs";
import path from "node:path";
import type { Page } from "@playwright/test";
import { privateKeyToAccount } from "viem/accounts";

/**
 * Test-only injected wallet for the Hyperliquid link: window.ethereum answers eth_chainId, eth_requestAccounts and
 * eth_signTypedData_v4, signing in Node with a viem local account. The key is anvil account 7, read at run time from
 * the fork's own anvil config (never written in a source file); the fork chain id is 31337.
 */
const FORK_DIR = process.env.FORK_DIR ?? path.resolve(__dirname, "../../../.fork");

const keys = () => (JSON.parse(readFileSync(path.join(FORK_DIR, "anvil-ely.json"), "utf8")) as { private_keys: string[] }).private_keys;
/** Anvil account 7 (the shim's first account) and 6 (a second address to change the link to). */
export const walletAccount = (i = 7) => privateKeyToAccount(keys()[i] as `0x${string}`);

export async function injectWallet(page: Page, chainId = 31337): Promise<`0x${string}`> {
  const account = walletAccount(7);
  const accounts = [walletAccount(7), walletAccount(6)];
  await page.exposeFunction("__forkSignTyped", async (signer: string, json: string) => {
    const who = accounts.find((a) => a.address.toLowerCase() === signer.toLowerCase());
    if (!who) throw new Error(`the shim wallet has no account ${signer}`);
    const t = JSON.parse(json) as { domain: Record<string, unknown>; types: Record<string, { name: string; type: string }[]>; primaryType: string; message: Record<string, unknown> };
    const { EIP712Domain: _drop, ...types } = t.types;
    void _drop;
    // uint fields arrive as decimal strings; viem wants bigint for them
    const message = { ...t.message };
    for (const f of types[t.primaryType] ?? []) if (/^uint/.test(f.type) && message[f.name] !== undefined) message[f.name] = BigInt(message[f.name] as string);
    return who.signTypedData({ domain: t.domain, types, primaryType: t.primaryType, message } as never);
  });
  await page.addInitScript(
    ({ addresses, chain }) => {
      const w = window as unknown as { ethereum: unknown; __forkSignTyped: (a: string, j: string) => Promise<string> };
      w.ethereum = {
        isMetaMask: true,
        request: async ({ method, params }: { method: string; params?: unknown[] }) => {
          if (method === "eth_chainId") return `0x${chain.toString(16)}`;
          if (method === "eth_requestAccounts" || method === "eth_accounts") return addresses;
          if (method === "eth_signTypedData_v4") return w.__forkSignTyped(String((params ?? [])[0]), String((params ?? [])[1]));
          throw new Error(`unsupported method ${method}`);
        },
      };
    },
    { addresses: accounts.map((a) => a.address), chain: chainId },
  );
  return account.address;
}
