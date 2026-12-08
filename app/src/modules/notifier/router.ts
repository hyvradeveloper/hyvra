import { and, desc, eq } from 'drizzle-orm';
import { z } from 'zod';
import { authedProcedure, t } from '../../api/trpc';
import { db } from '../../db/client';
import { notifications } from '../../db/schema';

export const notificationsRouter = t.router({
  /** The account's latest 50 notices, newest first. */
  list: authedProcedure.query(async ({ ctx }) => {
    const rows = await db
      .select()
      .from(notifications)
      .where(eq(notifications.accountId, ctx.session.accountId))
      .orderBy(desc(notifications.at))
      .limit(50);
    return rows.map((r) => ({
      id: r.id.toString(),
      kind: r.kind,
      body: r.body,
      read: r.readAt !== null,
      at: r.at.toISOString(),
    }));
  }),
  read: authedProcedure
    .input(z.object({ id: z.string().regex(/^\d{1,18}$/) }))
    .mutation(async ({ ctx, input }) => {
      await db
        .update(notifications)
        .set({ readAt: new Date() })
        .where(
          and(eq(notifications.id, BigInt(input.id)), eq(notifications.accountId, ctx.session.accountId)),
        );
      return { ok: true as const };
    }),
});
