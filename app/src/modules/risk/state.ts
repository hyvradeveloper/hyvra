import { eq } from 'drizzle-orm';
import { db } from '../../db/client';
import { auditLog, programState } from '../../db/schema';
import { notifyOps } from '../notifier/notify';

export type Program = 'primary' | 'backup' | 'paused';
export type ProgramView = {
  active: Program;
  ordersPaused: boolean;
  bin: string | null;
  note: string;
  updatedAt: Date;
};

const ID = 'card';

/** The single program_state row, created on first read with the primary program and orders open. */
export async function getProgramState(): Promise<ProgramView> {
  await db.insert(programState).values({ id: ID }).onConflictDoNothing();
  const [r] = await db.select().from(programState).where(eq(programState.id, ID));
  if (!r) throw new Error('program_state row missing');
  return {
    active: r.active as Program,
    ordersPaused: r.ordersPaused,
    bin: r.bin,
    note: r.note,
    updatedAt: r.updatedAt,
  };
}

async function change(
  actor: string,
  action: string,
  set: Partial<typeof programState.$inferInsert>,
  details: Record<string, unknown>,
  opsText: string,
): Promise<ProgramView> {
  await getProgramState();
  await db.transaction(async (tx) => {
    await tx
      .update(programState)
      .set({ ...set, updatedAt: new Date() })
      .where(eq(programState.id, ID));
    await tx.insert(auditLog).values({ actor, action, subject: ID, details });
  });
  await notifyOps(`program:${action}:${Date.now()}`, opsText);
  return getProgramState();
}

/** R10: new cards stop; reloads to existing cards continue (safety table). The reason is shown on the status page. */
export const pauseCardOrders = (actor: string, reason: string) =>
  change(
    actor,
    'risk.pause_card_orders',
    { ordersPaused: true, note: reason },
    { reason },
    `Card orders PAUSED: ${reason}`,
  );

/** R10: the unpause is named and immediate (same admin, no delay). */
export const resumeCardOrders = (actor: string) =>
  change(actor, 'risk.resume_card_orders', { ordersPaused: false, note: '' }, {}, 'Card orders resumed');

/** R10: a BIN action sends new cards to the other program and says so on the status page. */
export const switchProgram = (actor: string, to: 'primary' | 'backup') =>
  change(
    actor,
    'risk.switch_program',
    { active: to, note: `New cards now use the ${to} card program.` },
    { to },
    `Card program switched to ${to}`,
  );
