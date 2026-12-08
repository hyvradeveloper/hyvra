import { accounts } from '../../db/schema';
import type { Db } from '../../db/types';

export const addr = (n: number) => `0x${n.toString(16).padStart(40, '0')}` as `0x${string}`;

export async function makeAccount(db: Db, n: number, opts: { ageDays?: number; frozen?: boolean } = {}) {
  const [a] = await db
    .insert(accounts)
    .values({
      address: addr(n),
      frozen: opts.frozen ?? false,
      createdAt: new Date(Date.now() - (opts.ageDays ?? 0) * 86_400_000),
    })
    .returning();
  return a as typeof accounts.$inferSelect;
}
