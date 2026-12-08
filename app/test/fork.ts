/**
 * Fork health probe for integration tests that read upstream (Elysium) state through a local anvil fork.
 * Suites skip when the fork is down or has no code at the known upstream contracts.
 * Addresses: docs chain-facts rows "USDC on Elysium" and "WHYPE on Elysium" (checked 2026-12-07).
 */
const USDC = '0xb47c4C8F73F009CC0C0d3f92B388d13E293F0B65';
const WHYPE = '0xbA876237B0F021A6c6D852d6c26E107997cC5E81';

async function call(url: string, method: string, params: unknown[], ms: number): Promise<unknown> {
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
    signal: AbortSignal.timeout(ms),
  });
  const j = (await res.json()) as { result?: unknown; error?: { message: string } };
  if (j.error) throw new Error(j.error.message);
  return j.result;
}

/** True when the fork answers and has code at the known upstream contracts. */
export async function forkHealthy(url = 'http://127.0.0.1:8545', timeoutMs = 4000): Promise<boolean> {
  try {
    for (const addr of [USDC, WHYPE]) {
      const code = (await call(url, 'eth_getCode', [addr, 'latest'], timeoutMs)) as string;
      if (!code || code === '0x') return false;
    }
    return true;
  } catch {
    return false;
  }
}
