import type { Address, Hex } from 'viem';
import { keccak256, stringToHex } from 'viem';
import { type HlClient, HlUnclearError } from './hlClient';
import type { LinkState } from './link';

/** Test-only in-memory HyperCore: sends, ledger, new accounts. Not used by app code. */
export type SendMode = 'ok' | 'err' | 'timeout_sent' | 'timeout';

export function fakeHl(
  opts: { mode?: (dest: Address, n: number) => SendMode; newAccounts?: Set<string> } = {},
) {
  const ledger: Array<{ nonce: number; dest: string; amount: string; hash: Hex }> = [];
  const calls = { usdSend: [] as Array<{ dest: string; amount: string; nonce: number }>, findSend: 0 };
  const perDest = new Map<string, number>();
  const newAccounts = opts.newAccounts ?? new Set<string>();
  const record = (dest: string, amount: string, nonce: number) => {
    if (ledger.some((l) => l.nonce === nonce && l.dest === dest)) return; // HyperCore refuses a used nonce
    ledger.push({ nonce, dest, amount, hash: keccak256(stringToHex(`${dest}:${nonce}`)) });
    newAccounts.delete(dest);
  };
  const hl: HlClient = {
    async info<T>(body: object): Promise<T> {
      const b = body as { type: string; user: string };
      if (b.type === 'userRole')
        return { role: newAccounts.has(b.user.toLowerCase()) ? 'missing' : 'user' } as T;
      throw new Error(`fake info ${b.type}`);
    },
    async usdSend(p) {
      const dest = p.destination.toLowerCase();
      calls.usdSend.push({ dest, amount: p.amountUsd, nonce: p.nonceMs });
      const n = (perDest.get(dest) ?? 0) + 1;
      perDest.set(dest, n);
      const m = opts.mode?.(p.destination, n) ?? 'ok';
      if (m === 'ok') {
        record(dest, p.amountUsd, p.nonceMs);
        return { status: 'ok', response: { type: 'default' } };
      }
      if (m === 'err') return { status: 'err', response: 'Insufficient balance for withdrawal' };
      if (m === 'timeout_sent') record(dest, p.amountUsd, p.nonceMs);
      throw new HlUnclearError('hyperliquid /exchange unreachable: TimeoutError');
    },
    async findSend(nonceMs, destination) {
      calls.findSend++;
      const l = ledger.find((x) => x.nonce === nonceMs && x.dest === destination.toLowerCase());
      return l ? { hash: l.hash } : null;
    },
  };
  return { hl, ledger, calls, newAccounts };
}

export const linked = (address: string): LinkState => ({
  address: address as Address,
  pending: null,
  pendingUntil: null,
  verified: true,
});
