import type { Hex } from 'viem';
import { autoreloadRules } from '../../db/schema';
import type { Db } from '../../db/types';
import { seedCard } from '../cards/testkit';
import { newSessionKey, setSessionKeyEncKey } from './sessionKeys';

/** Test helpers for auto-reload (not imported by app code). */
export const TEST_KEK: Hex = `0x${'11'.repeat(32)}`; // not-a-key: test key-encryption key
setSessionKeyEncKey(TEST_KEK);

export async function seedRule(
  db: Db,
  opts: {
    status?: 'pending' | 'active' | 'cleared' | 'expired';
    cardStatus?: string;
    expiresAt?: Date;
    floor?: bigint;
    target?: bigint;
  } = {},
) {
  const s = await seedCard(db, { status: opts.cardStatus ?? 'issued' });
  const key = await newSessionKey(s.accountId);
  const [rule] = await db
    .insert(autoreloadRules)
    .values({
      accountId: s.accountId,
      cardId: s.card.id,
      floor: (opts.floor ?? 20_000_000n).toString(),
      target: (opts.target ?? 100_000_000n).toString(),
      dailyCap: '200000000',
      maxPerReload: '50000000',
      sessionKeyAddress: key.address.toLowerCase() as Hex,
      sessionKeyEnc: key.enc,
      expiresAt: opts.expiresAt ?? new Date(Date.now() + 80 * 86_400_000),
      status: opts.status ?? 'active',
    })
    .returning();
  return { ...s, rule: rule as typeof autoreloadRules.$inferSelect, key };
}
