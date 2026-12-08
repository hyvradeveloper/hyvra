import { eq } from 'drizzle-orm';
import { z } from 'zod';
import { adminProcedure, t } from '../../api/trpc';
import { db } from '../../db/client';
import { accounts, auditLog, riskEvents } from '../../db/schema';
import { AppError } from '../../lib/errors';
import { notifyOps } from '../notifier/notify';
import { getProgramState, pauseCardOrders, resumeCardOrders, switchProgram } from './state';

const reason = z.string().trim().min(3).max(200);
const accountId = z.uuid();

const view = async () => {
  const s = await getProgramState();
  return {
    active: s.active,
    ordersPaused: s.ordersPaused,
    bin: s.bin,
    note: s.note,
    updatedAt: s.updatedAt.toISOString(),
  };
};

async function setFrozen(actor: string, id: string, frozen: boolean, why: string | null) {
  const [row] = await db
    .update(accounts)
    .set({ frozen })
    .where(eq(accounts.id, id))
    .returning({ id: accounts.id });
  if (!row) throw new AppError('NOT_FOUND', 'Account not found.');
  await db.transaction(async (tx) => {
    await tx.insert(auditLog).values({
      actor,
      action: frozen ? 'risk.freeze_account' : 'risk.unfreeze_account',
      subject: id,
      details: { reason: why },
    });
    await tx.insert(riskEvents).values({
      accountId: id,
      kind: frozen ? 'admin_freeze' : 'admin_unfreeze',
      detail: { reason: why, actor },
      action: frozen ? 'blocked' : 'allowed',
    });
  });
  await notifyOps(
    `freeze:${id}:${frozen}`,
    `Account ${id} ${frozen ? 'frozen' : 'unfrozen'} by admin${why ? `: ${why}` : ''}`,
  );
  return { ok: true as const, frozen };
}

/**
 * admin.risk.*: admin sessions only (SIWE by an ADMIN_ADDRESSES wallet; those sessions carry no passkey `fresh` flag, so
 * the wallet signature is the fresh proof). Every call is audit-logged. Nothing here touches the chain (R15).
 */
export const riskAdminRouter = t.router({
  state: adminProcedure.query(view),
  pauseCardOrders: adminProcedure.input(z.object({ reason })).mutation(async ({ ctx, input }) => {
    await pauseCardOrders(ctx.session.address, input.reason);
    return view();
  }),
  resumeCardOrders: adminProcedure.mutation(async ({ ctx }) => {
    await resumeCardOrders(ctx.session.address);
    return view();
  }),
  switchProgram: adminProcedure
    .input(z.object({ to: z.enum(['primary', 'backup']) }))
    .mutation(async ({ ctx, input }) => {
      await switchProgram(ctx.session.address, input.to);
      return view();
    }),
  freezeAccount: adminProcedure
    .input(z.object({ accountId, reason }))
    .mutation(({ ctx, input }) => setFrozen(ctx.session.address, input.accountId, true, input.reason)),
  unfreezeAccount: adminProcedure
    .input(z.object({ accountId }))
    .mutation(({ ctx, input }) => setFrozen(ctx.session.address, input.accountId, false, null)),
});
