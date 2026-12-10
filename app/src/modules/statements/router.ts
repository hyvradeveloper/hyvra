import type { Hono } from 'hono';
import { z } from 'zod';
import { accountLimitKey, authedProcedure, limit, t } from '../../api/trpc';
import { config } from '../../config';
import { AppError, toHttp } from '../../lib/errors';
import type { Env } from '../../lib/http';
import { hit } from '../../lib/ratelimit';
import { loadSession, tokenFromCookie } from '../auth/service';
import { toCsv } from './csv';
import { MAX_RANGE_DAYS, type RawRow, statement, statementRows } from './statement';

// statements.* (todo 17). R10: the account always comes from the session; inputs carry dates only.

export const statementsLimit = limit('statements', 30, 60, accountLimitKey);
const iso = z.string().datetime({ offset: true });
const range = z.object({ from: iso, to: iso });
const DAY_MS = 86_400_000;

/** The default window: the last MAX_RANGE_DAYS days up to now. */
export const defaultRange = (now = new Date()) => ({
  from: new Date(now.getTime() - MAX_RANGE_DAYS * DAY_MS + 1),
  to: new Date(now.getTime() + 1),
});

const TITLE: Record<RawRow['kind'], string> = {
  reload: 'Card reload',
  reload_fee: 'Reload fee',
  refund: 'Reload refund',
  card_txn: 'Card purchase',
  card_reload: 'Reload',
  card_refund: 'Card refund',
  reward_claim: 'Cashback',
  reward_hl: 'Cashback to Hyperliquid',
  pay_in: 'Payment received',
  pay_out: 'Payment sent',
  fund_in: 'Funds added',
  card_issue: 'Card issue (izipay)',
  card_topup: 'Card top-up (izipay)',
  relay_fee: 'Relay bridge fee',
  card_pay_fee: 'Hyvra fee',
};
const CATEGORY: Record<RawRow['kind'], string> = {
  reload: 'Card reload',
  reload_fee: 'Card reload',
  refund: 'Card reload',
  card_txn: 'Card',
  card_reload: 'Card',
  card_refund: 'Card',
  reward_claim: 'Cashback',
  reward_hl: 'Cashback',
  pay_in: 'Payment',
  pay_out: 'Payment',
  fund_in: 'Funding',
  card_issue: 'Card',
  card_topup: 'Card',
  relay_fee: 'Card',
  card_pay_fee: 'Card',
};
const STATUS: Record<string, string> = {
  filled: 'Completed',
  confirmed: 'Completed',
  claimed: 'Completed',
  settled: 'Completed',
  sent: 'Completed',
  open: 'Pending',
  pending: 'Pending',
  posted: 'Claimable',
  refunded: 'Refunded',
  // direct card payments (issue fee step 11)
  done: 'Completed',
  deposited: 'Pending',
  processing: 'Pending',
  invoiced: 'Pending',
  review: 'Pending',
};

/** The site's activity row (web/src/lib/api/types.ts StatementRow), newest first, plus the statement fields. */
export const siteRow = (r: RawRow) => ({
  id: `${r.kind}:${r.ref}`,
  date: r.at,
  title: TITLE[r.kind],
  category: CATEGORY[r.kind],
  amount: { asset: r.asset, chainId: config.CHAIN_ID, raw: r.raw.toString(), decimals: r.decimals },
  status: STATUS[r.status] ?? r.status,
  kind: r.kind,
  ref: r.ref,
});

function parseRange(input: { from: string; to: string } | undefined) {
  return input ? { from: new Date(input.from), to: new Date(input.to) } : defaultRange();
}

export const statementsRouter = t.router({
  range: authedProcedure
    .use(statementsLimit)
    .input(range)
    .query(({ ctx, input }) => statement(ctx.session.accountId, new Date(input.from), new Date(input.to))),
  month: authedProcedure
    .use(statementsLimit)
    .input(z.object({ year: z.number().int().min(2024).max(2100), month: z.number().int().min(1).max(12) }))
    .query(({ ctx, input }) =>
      statement(
        ctx.session.accountId,
        new Date(Date.UTC(input.year, input.month - 1, 1)),
        new Date(Date.UTC(input.year, input.month, 1)),
      ),
    ),
  csv: authedProcedure
    .use(statementsLimit)
    .input(range.optional())
    .query(async ({ ctx, input }) => {
      const { from, to } = parseRange(input);
      const s = await statement(ctx.session.accountId, from, to);
      return { csv: toCsv(s.rows), filename: `Hyvra-Statement-${from.toISOString().slice(0, 10)}.csv` };
    }),
  list: authedProcedure.use(statementsLimit).query(async ({ ctx }) => {
    const { from, to } = defaultRange();
    return (await statementRows(ctx.session.accountId, from, to)).reverse().map(siteRow);
  }),
});

/** GET /statements.csv?from=&to= -> text/csv (todo 17 interface), same session cookie and limit as tRPC. */
export default function statementCsvRoute(app: Hono<Env>): void {
  app.get('/statements.csv', async (c) => {
    try {
      const session = await loadSession(tokenFromCookie(c.req.header('cookie')));
      if (session?.kind !== 'user' || !session.accountId)
        throw new AppError('UNAUTHENTICATED', 'Sign in first.');
      const { count } = await hit(`statements:${session.accountId}`, 60);
      if (count > 30) throw new AppError('RATE_LIMITED', 'Too many requests. Please slow down.');
      const q = { from: c.req.query('from'), to: c.req.query('to') };
      const parsed = q.from || q.to ? range.safeParse(q) : null;
      if (parsed && !parsed.success) throw new AppError('VALIDATION', 'The date range is not valid.');
      const { from, to } = parseRange(parsed?.data);
      const s = await statement(session.accountId, from, to);
      return c.body(toCsv(s.rows), 200, {
        'content-type': 'text/csv; charset=utf-8',
        'content-disposition': `attachment; filename="Hyvra-Statement-${from.toISOString().slice(0, 10)}.csv"`,
        'cache-control': 'no-store',
      });
    } catch (err) {
      const h = toHttp(err);
      return c.json(h.body, h.status as 400);
    }
  });
}
