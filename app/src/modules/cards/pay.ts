import { randomUUID } from 'node:crypto';
import { and, eq, inArray, isNull, or, sql } from 'drizzle-orm';
import {
  type Address,
  decodeEventLog,
  decodeFunctionData,
  encodeFunctionData,
  erc20Abi,
  getAddress,
  type Hex,
  parseAbi,
  parseAbiItem,
} from 'viem';
import { entryPoint07Abi } from 'viem/account-abstraction';
import { db } from '../../db/client';
import { accounts, cardPayments, cardPayOps, cards } from '../../db/schema';
import { sendAlert } from '../../lib/alerts';
import { requireAddress } from '../../lib/contracts';
import { AppError } from '../../lib/errors';
import { logger } from '../../lib/logger';
import { getRedis } from '../../lib/redis';
import { publicClient } from '../../lib/viem';
import { ENTRYPOINT } from '../accounts/kernel';
import { currentBundler, prepareUserOp } from '../accounts/service';
import {
  assertInvoiceQuoteIsSafe,
  INVOICE_DEST,
  type InvoiceNetwork,
  invoiceUnits,
  quoteInvoicePay,
  quoteRequestId,
  quoteTxs,
  type RelayQuote,
  type RelayRequestState,
  relayRequestStatus,
  relayRequestTxHashes,
  relaySettings,
} from '../relay/client';
import { getProgramState } from '../risk/state';
import { adapter } from './adapter';
import { assertIssueBuildAllowed, finishIssue } from './service';
import {
  assertWritesAllowed,
  cardSettings,
  FROZEN_MESSAGE,
  mockInProduction,
  sandboxInProduction,
  unavailable,
} from './settings';
import { feeCreditOf, relayTopupCap } from './topup';

// Issue fee design 3 steps 5-7: the user's own account pays an izipay invoice through Relay in one user operation
// (USDC.approve to the Relay depository, then depositErc20 from the account). The server builds and records it; the
// site signs it with the passkey and sends it through account.submit. The settlement key is never used.

const DEPOSIT_ABI = parseAbi([
  'function depositErc20(address depositor, address token, uint256 amount, bytes32 id)',
]);
const USDC_TRANSFER = parseAbiItem('event Transfer(address indexed from, address indexed to, uint256 value)');
const USER_OP_EVENT = parseAbiItem(
  'event UserOperationEvent(bytes32 indexed userOpHash, address indexed sender, address indexed paymaster, uint256 nonce, bool success, uint256 actualGasCost, uint256 actualGasUsed)',
);
/** How far back (blocks) the dead-build check looks for a UserOperationEvent of a build. */
const OP_EVENT_LOOKBACK = 200_000n;

export const ISSUE_PAY_REVIEW = 'We are checking this payment. Do not pay again.';
export const INVOICE_EXPIRED = 'The invoice expired. Nothing was paid; start again.';

/** Chain, Relay and account reads of card pay (swapped in tests). */
export const cardPayDeps = {
  now: () => Date.now(),
  quote: quoteInvoicePay,
  relayStatus: (requestId: string): Promise<RelayRequestState> => relayRequestStatus(requestId),
  prepare: prepareUserOp,
  /** FeeSplitter (the Hyvra fee on a direct top-up goes there and nowhere else). */
  splitter: (): Address => requireAddress('splitter'),
  receipt: (hash: Hex) => currentBundler().receipt(hash),
  /** The account's EntryPoint nonce (key 0) at a block, and that block. */
  async nonceAt(sender: Address): Promise<{ nonce: bigint; block: bigint }> {
    const block = await publicClient.getBlockNumber();
    const nonce = (await publicClient.readContract({
      address: ENTRYPOINT,
      abi: entryPoint07Abi,
      functionName: 'getNonce',
      args: [sender, 0n],
      blockNumber: block,
    })) as bigint;
    return { nonce, block };
  },
  /** True when the EntryPoint logged a UserOperationEvent for `hash` up to `toBlock`. */
  async opEventSeen(hash: Hex, sender: Address, toBlock: bigint): Promise<boolean> {
    const logs = await publicClient.getLogs({
      address: ENTRYPOINT,
      event: USER_OP_EVENT,
      args: { userOpHash: hash, sender },
      fromBlock: toBlock > OP_EVENT_LOOKBACK ? toBlock - OP_EVENT_LOOKBACK : 0n,
      toBlock,
    });
    return logs.length > 0;
  },
  /** True when the transaction holds a USDC Transfer from `from` to a Relay target of exactly `amount`. */
  async depositSeen(txHash: Hex, from: Address, amount: bigint): Promise<boolean> {
    const r = await publicClient.getTransactionReceipt({ hash: txHash });
    return r.logs.some((l) => {
      if (l.address.toLowerCase() !== relaySettings.usdc) return false;
      try {
        const ev = decodeEventLog({ abi: erc20Abi, data: l.data, topics: l.topics });
        return (
          ev.eventName === 'Transfer' &&
          ev.args.from.toLowerCase() === from.toLowerCase() &&
          relaySettings.allowedTargets.includes(ev.args.to.toLowerCase()) &&
          ev.args.value === amount
        );
      } catch {
        return false;
      }
    });
  },
  /** Outgoing transactions Relay's status answer names for this request id (a refund's own transactions). */
  relayTxHashes: (requestId: string): Promise<string[]> => relayRequestTxHashes(requestId),
  /**
   * Design 7 row 14: every USDC Transfer into `to` on Elysium at or after the deposit transaction's block, with its
   * transaction hash and log index. A read error is null (the row waits, then goes to review).
   */
  async inboundUsdc(
    depositTx: Hex,
    to: Address,
  ): Promise<{ depositBlock: bigint; transfers: InboundUsdc[] } | null> {
    try {
      const r = await publicClient.getTransactionReceipt({ hash: depositTx });
      const logs = await publicClient.getLogs({
        address: getAddress(relaySettings.usdc),
        event: USDC_TRANSFER,
        args: { to },
        fromBlock: r.blockNumber,
      });
      const transfers: InboundUsdc[] = [];
      for (const l of logs)
        if (l.args.from && l.args.to && l.transactionHash && l.logIndex !== null && l.blockNumber !== null)
          transfers.push({
            from: l.args.from,
            to: l.args.to,
            value: l.args.value ?? 0n,
            txHash: l.transactionHash,
            logIndex: l.logIndex,
            blockNumber: l.blockNumber,
          });
      return { depositBlock: r.blockNumber, transfers };
    } catch {
      return null;
    }
  },
};

/** One USDC Transfer log into an account. */
export type InboundUsdc = {
  from: Address;
  to: Address;
  value: bigint;
  txHash: Hex;
  logIndex: number;
  blockNumber: bigint;
};

/**
 * Design 7 row 14, narrowed: the Transfer logs that can be this row's Relay refund. Each must be into the account, from
 * a Relay address (a RELAY_ALLOWED_TARGETS depository) or inside a transaction Relay's status answer names for this
 * request id, at or after the deposit block, of the amount this row deposited, less at most the Relay fee its own
 * quote reported (deposited minus the invoice). Anything else (an exchange withdrawal, a transfer from another account)
 * is never a refund: the row stays for review.
 */
export function matchRefund(
  transfers: InboundUsdc[],
  m: { account: Address; depositBlock: bigint; deposited: bigint; owed: bigint; relayTxs: string[] },
): InboundUsdc[] {
  const account = m.account.toLowerCase();
  // the least a refund may be: the invoice (Relay kept at most its quoted fee), never above the deposit
  let least = m.owed;
  if (least > m.deposited) least = m.deposited;
  return transfers.filter(
    (t) =>
      t.to.toLowerCase() === account &&
      t.from.toLowerCase() !== account &&
      t.blockNumber >= m.depositBlock &&
      t.value <= m.deposited &&
      t.value >= least &&
      (relaySettings.allowedTargets.includes(t.from.toLowerCase()) ||
        m.relayTxs.includes(t.txHash.toLowerCase())),
  );
}

type PayRow = typeof cardPayments.$inferSelect;
type OpRow = typeof cardPayOps.$inferSelect;

/** Invoice amount in USD micros, rounded up (BSC USDT has 18 decimals, Tron 6). */
export function invoiceMicros(row: Pick<PayRow, 'payAmount' | 'network'>): bigint {
  const network = row.network as InvoiceNetwork;
  const scale = 10n ** BigInt(INVOICE_DEST[network].decimals - 6);
  const units = invoiceUnits(row.payAmount, network);
  return (units + scale - 1n) / scale;
}

export type BuildState = 'landed' | 'reverted' | 'dead' | 'open' | 'unresolved';

/**
 * Design 3 step 7: what became of one recorded build. landed (receipt success AND the transaction moved exactly
 * amountIn USDC from the account to the depository), reverted (receipt not success), dead (the account nonce passed
 * the build's nonce AND no UserOperationEvent for its hash up to the block the nonce was read at), open (the nonce has
 * not moved: nothing landed, a rebuild shares the nonce), or unresolved (anything else: no new build past it).
 * A resolved result is written once (conditional on result is null).
 */
export async function settleBuild(op: OpRow, sender: Address): Promise<BuildState> {
  if (op.result === 'landed' || op.result === 'reverted' || op.result === 'dead') return op.result;
  const hash = op.userOpHash as Hex;
  const r = await cardPayDeps.receipt(hash);
  let result: 'landed' | 'reverted' | 'dead' | null = null;
  if (r) {
    if (!r.success) result = 'reverted';
    else if (await cardPayDeps.depositSeen(r.txHash, sender, BigInt(op.amountIn))) result = 'landed';
    else {
      await sendAlert(
        'card_pay:review',
        'critical',
        'card_pay:review: a card pay operation landed without the deposit',
        {
          paymentId: op.paymentId,
          opId: op.id,
        },
      );
      return 'unresolved';
    }
  } else {
    const { nonce, block } = await cardPayDeps.nonceAt(sender);
    if (nonce <= BigInt(op.nonce)) return 'open';
    if (await cardPayDeps.opEventSeen(hash, sender, block)) return 'unresolved';
    result = 'dead';
  }
  await db
    .update(cardPayOps)
    .set({ result, txHash: r?.txHash ?? null })
    .where(and(eq(cardPayOps.id, op.id), isNull(cardPayOps.result)));
  return result;
}

/** Settles every recorded build of a payment; a landed one moves the row `invoiced` -> `deposited`. */
export async function settleBuilds(
  row: PayRow,
  sender: Address,
): Promise<{ landed: boolean; unresolved: boolean }> {
  const ops = await db.select().from(cardPayOps).where(eq(cardPayOps.paymentId, row.id));
  let landed = false;
  let unresolved = false;
  let feePaid = 0n;
  for (const op of ops) {
    const st = await settleBuild(op, sender);
    if (st === 'landed') {
      landed = true;
      // the fee transfer is a call of the same operation: it landed with the deposit (design 4 fee credit)
      feePaid += BigInt(op.fee);
    }
    if (st === 'unresolved') unresolved = true;
  }
  if (landed) {
    // the fee landed whatever the row's status (a late build on an expired invoice goes to review with its fee
    // recorded, so a refund close credits it)
    if (feePaid > 0n)
      await db
        .update(cardPayments)
        .set({ feePaid: feePaid.toString() })
        .where(and(eq(cardPayments.id, row.id), eq(cardPayments.feePaid, '0')));
    await db
      .update(cardPayments)
      .set({ status: 'deposited', updatedAt: new Date(cardPayDeps.now()) })
      .where(and(eq(cardPayments.id, row.id), eq(cardPayments.status, 'invoiced')));
  }
  return { landed, unresolved };
}

/** Design 3 step 5: exactly USDC.approve(depository, amountIn) then depositErc20(account, USDC, amountIn, id). */
function assertPayCalls(calls: ReturnType<typeof quoteTxs>, sender: Address, amountIn: bigint): void {
  const refuse = (why: string): never => {
    logger.error({ why }, 'card pay: quote calls refused');
    throw unavailable();
  };
  if (calls.length !== 2) refuse('not exactly approve and one deposit');
  const [approve, deposit] = calls as [(typeof calls)[0], (typeof calls)[0]];
  if (approve.to.toLowerCase() !== relaySettings.usdc || approve.value !== 0n)
    refuse('first call is not USDC');
  let decoded: { functionName: string; args: readonly unknown[] } | null = null;
  try {
    decoded = decodeFunctionData({ abi: erc20Abi, data: approve.data });
  } catch {
    decoded = null;
  }
  if (decoded?.functionName !== 'approve') refuse('first call is not approve');
  const spender = String(decoded?.args[0]).toLowerCase();
  const approved = decoded?.args[1] as bigint;
  if (!relaySettings.allowedTargets.includes(spender)) refuse('approve to an unknown spender');
  if (approved !== amountIn) refuse('approve is not the input');
  if (deposit.to.toLowerCase() !== spender || deposit.value !== 0n)
    refuse('deposit is not on the depository');
  try {
    const d = decodeFunctionData({ abi: DEPOSIT_ABI, data: deposit.data });
    const [depositor, token, amount] = d.args;
    if (getAddress(depositor) !== getAddress(sender)) refuse('deposit names another depositor');
    if (token.toLowerCase() !== relaySettings.usdc) refuse('deposit is not USDC');
    if (amount !== amountIn) refuse('deposit is not the input');
  } catch (e) {
    if (e instanceof AppError) throw e;
    refuse('deposit unreadable');
  }
}

export type CardPayBuild = {
  id: string;
  userOp: Record<string, unknown>;
  hash: Hex;
  challenge: string;
  sponsored: boolean;
  notice: { code: string; message: string } | null;
  /**
   * The built operation's own numbers (USD / USDC micros). Issue: izipay fee, Relay fee, total sent. Top-up: the
   * amount izipay invoiced, the Relay fee, the Hyvra fee sent to FeeSplitter, and the total sent.
   */
  lines: { issueFee?: string; topupAmount?: string; hyvraFee?: string; relayFee: string; total: string };
  invoiceExpiresAt: string;
};

/**
 * Design 4 fee credit: the gross fee due on this top-up less the account's credit (CARD_DIRECT_FEE_ENABLED off: 0).
 * The credit is taken off here only: the row is still `invoiced`, so feeCreditOf leaves its own fee out, and once it
 * settles its gross fee due counts as used, so a credit pays for one fee and is then gone.
 */
async function feeToPay(row: PayRow): Promise<bigint> {
  if (!cardSettings.directFeeEnabled) return 0n;
  const due = BigInt(row.feeDue);
  if (due <= 0n) return 0n;
  const credit = await feeCreditOf(row.accountId);
  return due > credit ? due - credit : 0n;
}

/**
 * Design 4 step 3: the most Relay may take in for a top-up of A: the smaller of A + RELAY_TOPUP_MAX_FEE_MICROS +
 * RELAY_TOPUP_MAX_FEE_BPS of A, and what the user agreed to (max total, headroom included) less the fee call.
 */
function topupMaxIn(row: PayRow, fee: bigint): bigint {
  const amount = BigInt(row.amount);
  const cap = amount + relayTopupCap(amount);
  const agreed = BigInt(row.maxTotal ?? 0) - fee;
  return agreed < cap ? agreed : cap;
}

/** card.payBuild: the one user operation that pays the account's own invoice (design 3 step 5). */
export async function buildCardPay(accountId: string, paymentId: string): Promise<CardPayBuild> {
  const [row] = await db.select().from(cardPayments).where(eq(cardPayments.id, paymentId));
  if (!row || row.accountId !== accountId) throw new AppError('NOT_FOUND', 'Payment not found.', 404);
  if (row.kind !== 'issue' && row.kind !== 'topup') throw new AppError('VALIDATION', 'Not a card payment.');
  const topup = row.kind === 'topup';
  if (row.status !== 'invoiced')
    throw new AppError('CONFLICT', 'This payment is not waiting for you to pay.', 409);
  const now = cardPayDeps.now();
  if (row.invoiceExpiresAt.getTime() - now < cardSettings.payMinInvoiceLeftSec * 1000)
    throw new AppError('CONFLICT', INVOICE_EXPIRED, 409);
  // F8: kill switches and the card program pause are re-checked at build
  assertWritesAllowed();
  if (mockInProduction() || sandboxInProduction()) throw unavailable();
  const [acct] = await db.select().from(accounts).where(eq(accounts.id, accountId));
  if (!acct) throw new AppError('NOT_FOUND', 'Account not found.', 404);
  if (acct.frozen) throw new AppError('FORBIDDEN', 'This account is frozen.', 403);
  const program = await getProgramState();
  if (topup) {
    if (program.active === 'paused')
      throw new AppError('UPSTREAM_UNAVAILABLE', 'Reloads are paused. Please try again later.', 503);
    const [card] = row.cardId ? await db.select().from(cards).where(eq(cards.id, row.cardId)) : [];
    if (!card || card.accountId !== accountId) throw new AppError('NOT_FOUND', 'Payment not found.', 404);
    if (card.status === 'frozen') throw new AppError('CONFLICT', `${FROZEN_MESSAGE}.`, 409);
  } else if (program.ordersPaused || program.active === 'paused')
    throw new AppError('UPSTREAM_UNAVAILABLE', 'New cards are paused. Please try again later.', 503);
  const sender = getAddress(acct.address);
  // sybil fill: an issue build needs the fee plus the Relay cap held now, and today's paid issues under the cap
  if (!topup) await assertIssueBuildAllowed(sender);

  const lock = `cards:pay:build:${row.id}`;
  const token = randomUUID();
  if ((await getRedis().set(lock, token, 'EX', 60, 'NX')) !== 'OK')
    throw new AppError('CONFLICT', 'This payment is being prepared. Try again in a moment.', 409);
  try {
    // earlier builds first: one that landed ends building; one unresolved after the nonce moved blocks a new one
    const settled = await settleBuilds(row, sender);
    if (settled.landed) throw new AppError('CONFLICT', 'Payment sent. Bridging through Relay.', 409);
    if (settled.unresolved) throw new AppError('CONFLICT', ISSUE_PAY_REVIEW, 409);

    const network = row.network as InvoiceNetwork;
    const outUnits = invoiceUnits(row.payAmount, network);
    const owed = invoiceMicros(row);
    let q: RelayQuote;
    try {
      q = await cardPayDeps.quote({ user: sender, recipient: row.payAddress, network, outUnits });
    } catch (err) {
      logger.warn({ err: (err as Error).message }, 'card pay: quote failed');
      throw new AppError('UPSTREAM_UNAVAILABLE', 'Relay is not answering. Try again in a moment.', 503);
    }
    // design 4 step 3: the top-up fee call pays the fee due less the account's fee credit
    const fee = topup ? await feeToPay(row) : 0n;
    const maxInMicros = topup ? topupMaxIn(row, fee) : owed + cardSettings.relayIssueMaxFeeMicros;
    let amountIn: bigint;
    try {
      amountIn = assertInvoiceQuoteIsSafe(q, {
        user: sender,
        recipient: row.payAddress,
        network,
        outUnits,
        maxInMicros,
      });
    } catch (err) {
      logger.warn({ err: (err as Error).message }, 'card pay: quote refused');
      throw unavailable();
    }
    const requestId = quoteRequestId(q);
    if (!requestId) throw unavailable();
    const quoted = quoteTxs(q);
    assertPayCalls(quoted, sender, amountIn);
    if (topup && amountIn + fee > BigInt(row.maxTotal ?? 0))
      throw new AppError('CONFLICT', 'The price changed. Get a new quote.', 409);
    const calls =
      fee > 0n
        ? [
            ...quoted,
            {
              to: getAddress(relaySettings.usdc),
              data: encodeFunctionData({
                abi: erc20Abi,
                functionName: 'transfer',
                args: [cardPayDeps.splitter(), fee],
              }),
              value: 0n,
            },
          ]
        : quoted;
    const built = await cardPayDeps.prepare(accountId, calls, { purpose: 'card_pay' });
    // recorded before the answer leaves: the worker can always settle a build the user may sign
    await db.insert(cardPayOps).values({
      paymentId: row.id,
      userOpHash: built.hash,
      nonce: built.userOp.nonce.toString(),
      relayRequestId: requestId,
      amountIn: amountIn.toString(),
      fee: fee.toString(),
    });
    const userOp = Object.fromEntries(
      Object.entries(built.userOp).map(([k, v]) => [k, typeof v === 'bigint' ? v.toString() : v]),
    );
    return {
      id: built.id,
      userOp,
      hash: built.hash,
      challenge: built.challenge,
      sponsored: built.sponsored,
      notice: built.notice ?? null,
      lines: topup
        ? {
            topupAmount: owed.toString(),
            hyvraFee: fee.toString(),
            relayFee: (amountIn > owed ? amountIn - owed : 0n).toString(),
            total: (amountIn + fee).toString(),
          }
        : {
            issueFee: owed.toString(),
            relayFee: (amountIn > owed ? amountIn - owed : 0n).toString(),
            total: amountIn.toString(),
          },
      invoiceExpiresAt: row.invoiceExpiresAt.toISOString(),
    };
  } finally {
    await getRedis().eval(
      "if redis.call('get', KEYS[1]) == ARGV[1] then return redis.call('del', KEYS[1]) end return 0",
      1,
      lock,
      token,
    );
  }
}

// ---------------------------------------------------------------- job cards:pay (design 3 step 7)

export const CARD_PAY_EVERY_MS = 10_000;

type Move = {
  from: PayRow['status'];
  to: PayRow['status'];
  error?: string;
  alert?: { key: string; message: string };
};

/** Every status change is a conditional UPDATE on the old status; the alert goes out only when this pass moved it. */
async function move(row: PayRow, m: Move): Promise<boolean> {
  const now = new Date(cardPayDeps.now());
  const moved = await db
    .update(cardPayments)
    .set({
      status: m.to,
      updatedAt: now,
      ...(m.error ? { error: m.error } : {}),
      ...(m.to === 'refunded' || m.to === 'expired' ? { doneAt: now } : {}),
    })
    .where(and(eq(cardPayments.id, row.id), eq(cardPayments.status, m.from)))
    .returning({ id: cardPayments.id });
  if (moved.length && m.alert)
    await sendAlert(m.alert.key, 'critical', `${m.alert.key}: ${m.alert.message}`, {
      paymentRow: row.id,
      kind: row.kind,
      support: row.id.slice(0, 8),
    });
  return moved.length > 0;
}

const toReview = (from: PayRow['status'], error: string, key = 'card_pay:review', message = error): Move => ({
  from,
  to: 'review',
  error,
  alert: { key, message },
});

/**
 * Design 7 row 14: move a deposited row to refunded only with a matched Relay refund log no other row holds, recorded
 * on the row in the same conditional update. False when nothing matches (or the log was taken first).
 */
async function settleRefund(row: PayRow, landed: OpRow, sender: Address): Promise<boolean> {
  if (!landed.txHash) return false;
  const seen = await cardPayDeps.inboundUsdc(landed.txHash as Hex, sender);
  if (!seen) return false;
  const relayTxs = await cardPayDeps.relayTxHashes(landed.relayRequestId);
  const found = matchRefund(seen.transfers, {
    account: sender,
    depositBlock: seen.depositBlock,
    deposited: BigInt(landed.amountIn),
    owed: invoiceMicros(row),
    relayTxs,
  });
  for (const t of found) {
    const txHash = t.txHash.toLowerCase();
    const [taken] = await db
      .select({ id: cardPayments.id })
      .from(cardPayments)
      .where(and(eq(cardPayments.refundTxHash, txHash), eq(cardPayments.refundLogIndex, t.logIndex)));
    if (taken) continue;
    const now = new Date(cardPayDeps.now());
    try {
      const moved = await db
        .update(cardPayments)
        .set({
          status: 'refunded',
          updatedAt: now,
          doneAt: now,
          refundTxHash: txHash,
          refundLogIndex: t.logIndex,
        })
        .where(and(eq(cardPayments.id, row.id), eq(cardPayments.status, 'deposited')))
        .returning({ id: cardPayments.id });
      return moved.length > 0;
    } catch (err) {
      // another row took this log between the read and the write (unique index): try the next one
      logger.warn({ paymentRow: row.id, err: (err as Error).message }, 'card pay: refund log already taken');
    }
  }
  return false;
}

/** One payment row, one step forward. Throws are caught by the pass (one bad row never stops it). */
export async function advancePayment(row: PayRow): Promise<PayRow['status']> {
  const [acct] = await db
    .select({ address: accounts.address })
    .from(accounts)
    .where(eq(accounts.id, row.accountId));
  if (!acct) return row.status;
  const sender = getAddress(acct.address);
  const now = cardPayDeps.now();
  if (row.status === 'invoiced' || row.status === 'expired') {
    const settled = await settleBuilds(row, sender);
    if (settled.landed) {
      // failure mode 16: a build signed earlier landed after the invoice expired: the money is at izipay
      if (row.status === 'expired') await move(row, toReview('expired', 'paid after the invoice expired'));
      if (row.status === 'expired') return 'review';
      const [next] = await db.select().from(cardPayments).where(eq(cardPayments.id, row.id));
      return next?.status === 'deposited' ? advancePayment(next) : (next?.status ?? row.status);
    }
    if (row.status === 'invoiced' && now >= row.invoiceExpiresAt.getTime() && !settled.unresolved) {
      // a build whose nonce has not moved may still be sent: the row stays in the pass while it is unresolved, and a
      // late landing goes to review (failure mode 16)
      if (await move(row, { from: 'invoiced', to: 'expired' })) return 'expired';
    }
    return row.status;
  }
  const graceOver = now - row.updatedAt.getTime() > cardSettings.payReviewGraceSec * 1000;
  if (row.status === 'deposited') {
    const [landed] = await db
      .select()
      .from(cardPayOps)
      .where(and(eq(cardPayOps.paymentId, row.id), eq(cardPayOps.result, 'landed')));
    if (!landed) {
      await move(row, toReview('deposited', 'deposited with no landed build'));
      return 'review';
    }
    const st = await cardPayDeps.relayStatus(landed.relayRequestId);
    if (st === 'success' && (await move(row, { from: 'deposited', to: 'processing' })))
      return advancePayment({ ...row, status: 'processing', updatedAt: new Date(now) });
    if (st === 'refund') {
      // design 7 row 14: refunded only once the USDC is back in the account; Relay may refund on the destination
      // chain to izipay's pay address (the order's refunds name it), which leaves the user's money at izipay
      // (one log settles one row: the matched tx hash and log index are written with the move, under a unique index)
      if (landed.txHash && (await settleRefund(row, landed, sender))) return 'refunded';
      if (graceOver) {
        await move(
          row,
          toReview(
            'deposited',
            'relay refund not back in the account',
            'card_pay:relay_refund',
            'Relay reported a refund that did not come back to the account (it may be at the izipay pay address)',
          ),
        );
        return 'review';
      }
      return row.status;
    }
    if (st === 'failure') {
      await move(
        row,
        toReview('deposited', 'relay failure', 'card_pay:relay_failure', 'Relay reported failure'),
      );
      return 'review';
    }
    if (graceOver) {
      await move(row, toReview('deposited', 'relay past the grace time'));
      return 'review';
    }
    return row.status;
  }
  if (row.status === 'processing' && row.kind === 'topup' && row.izipayTopupId) {
    // design 4 step 5: izipay credited ends the top-up; rejected after payment goes to review
    const st = await adapter().reloadStatus(row.izipayTopupId);
    if (st === 'credited') {
      const doneAt = new Date(now);
      const moved = await db
        .update(cardPayments)
        .set({ status: 'done', doneAt, updatedAt: doneAt })
        .where(and(eq(cardPayments.id, row.id), eq(cardPayments.status, 'processing')))
        .returning({ id: cardPayments.id });
      return moved.length ? 'done' : row.status;
    }
    if (st === 'rejected') {
      await move(row, toReview('processing', 'izipay rejected the top-up after payment'));
      return 'review';
    }
    if (graceOver) {
      await move(row, toReview('processing', 'izipay past the grace time'));
      return 'review';
    }
    return row.status;
  }
  if (row.status === 'processing' && row.kind === 'issue' && row.izipayCardId) {
    const a = adapter();
    if (!a.cardStatus) return row.status;
    const c = await a.cardStatus(row.izipayCardId);
    if (c.status === 'issued') {
      const fin = await finishIssue(row, c.last4);
      if (fin === 'mismatch') {
        // the user paid for this card but the account holds another one: review with a support id
        await move(row, toReview('processing', 'issued card does not match the account card'));
        return 'review';
      }
      return fin === 'done' ? 'done' : row.status;
    }
    if (c.status === 'failed') {
      await move(row, toReview('processing', 'izipay reported the issue failed'));
      return 'review';
    }
    if (graceOver) {
      await move(row, toReview('processing', 'izipay past the grace time'));
      return 'review';
    }
  }
  return row.status;
}

/** Job cards:pay: every open payment row, and expired rows with a build not yet resolved. */
export async function payPass(max = 50): Promise<{ seen: number; failed: number }> {
  const rows = await db
    .select()
    .from(cardPayments)
    .where(
      or(
        inArray(cardPayments.status, ['invoiced', 'deposited', 'processing']),
        and(
          eq(cardPayments.status, 'expired'),
          sql`exists (select 1 from card_pay_ops o where o.payment_id = ${cardPayments.id} and o.result is null)`,
        ),
      ),
    )
    .orderBy(cardPayments.createdAt)
    .limit(max);
  let failed = 0;
  for (const row of rows) {
    try {
      await advancePayment(row);
    } catch (err) {
      failed++;
      logger.warn({ paymentRow: row.id, err: (err as Error).message }, 'cards:pay: row skipped this pass');
    }
  }
  return { seen: rows.length, failed };
}
