import { eq } from 'drizzle-orm';
import type { Address } from 'viem';
import exploitFile from '../../../data/sanctions/exploit.json';
import { db } from '../../db/client';
import { accounts, riskEvents, sanctionedAddresses } from '../../db/schema';
import { logger } from '../../lib/logger';
import { notifyOps } from '../notifier/notify';
import { ensureSanctionsLoaded } from './sanctions';

export type Hit = 'sanctioned' | 'exploit';

/** R3: data/sanctions/exploit.json, curated by hand, merged into every screening. Replaceable in tests. */
export const screeningDeps = {
  exploit: new Set<string>((exploitFile.addresses as string[]).map((a) => a.toLowerCase())),
};

/** R1 to R3: SDN set (table, snapshot-backed) merged with the exploit list. Never runs against an empty SDN set. */
export async function screenAddress(addr: Address | string): Promise<Hit | null> {
  const a = addr.toLowerCase();
  if (screeningDeps.exploit.has(a)) return 'exploit';
  const lookup = async () => {
    const [row] = await db
      .select({ a: sanctionedAddresses.address })
      .from(sanctionedAddresses)
      .where(eq(sanctionedAddresses.address, a as `0x${string}`))
      .limit(1);
    return !!row;
  };
  if (await lookup()) return 'sanctioned';
  if ((await ensureSanctionsLoaded()) && (await lookup())) return 'sanctioned';
  return null;
}

/** R4: a hit is logged as `screening_hit` (blocked) and freezes the account until an admin reviews it. */
export async function recordHit(
  accountId: string | null,
  addr: string,
  hit: Hit,
  where: string,
): Promise<void> {
  await db.insert(riskEvents).values({
    accountId,
    kind: 'screening_hit',
    detail: { address: addr.toLowerCase(), list: hit, where },
    action: 'blocked',
  });
  if (accountId) await db.update(accounts).set({ frozen: true }).where(eq(accounts.id, accountId));
  logger.warn({ accountId, hit, where }, 'screening hit: blocked');
  await notifyOps(
    `screen:${accountId ?? addr.toLowerCase()}`,
    `Screening hit (${hit}) at ${where}; ${accountId ? `account ${accountId} frozen` : 'no account'}`,
  );
}

/** Screens one address for an account (or none); a hit is recorded, and freezes the account when there is one. */
export async function screenFor(
  accountId: string | null,
  addr: Address | string,
  where: string,
): Promise<Hit | null> {
  const hit = await screenAddress(addr);
  if (hit) await recordHit(accountId, addr, hit, where);
  return hit;
}
