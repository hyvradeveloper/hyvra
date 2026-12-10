import { sql } from 'drizzle-orm';
import {
  bigint,
  bigserial,
  boolean,
  char,
  check,
  customType,
  date,
  index,
  integer,
  jsonb,
  numeric,
  type PgColumn,
  pgTable,
  primaryKey,
  smallint,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from 'drizzle-orm/pg-core';

/**
 * Hyvra data model: spec section 8 tables with the spec's exact names and types, then the additions.
 *
 * AMOUNT CONVENTION: every spec `numeric` column holds RAW INTEGER BASE UNITS, never a decimal:
 * USD values and USDC in micros (6 dp), HYPE and kHYPE in wei (18 dp), `epochs.scale` in 1e18 fixed point.
 * Each one carries `CHECK (col = trunc(col))` so a fraction can never be stored. Decimals are read on chain at boot
 * (`decimals()` for USDC and kHYPE) and the worker refuses to start if they are not 6 and 18.
 * Drizzle maps these columns to strings: convert with BigInt(), never Number().
 *
 * `bytea` columns are 0x-prefixed lowercase hex strings in TypeScript.
 */

const ts = (name: string) => timestamp(name, { withTimezone: true });
const createdAt = () => ts('created_at').notNull().defaultNow();
/** Raw integer base units (see the header). */
const units = (name: string) => numeric(name);
const isInt = (name: string, col: PgColumn) => check(`${name}_int_chk`, sql`${col} = trunc(${col})`);

/** 0x-hex in TypeScript, bytea in Postgres. */
export const bytea = customType<{ data: `0x${string}`; driverData: Buffer }>({
  dataType: () => 'bytea',
  toDriver: (v) => Buffer.from(v.slice(2), 'hex'),
  fromDriver: (v) => `0x${Buffer.from(v).toString('hex')}` as `0x${string}`,
});

/** Todo 01: one key-value row per schema fact. */
export const schemaMeta = pgTable('schema_meta', {
  key: text('key').primaryKey(),
  value: text('value').notNull(),
  updatedAt: ts('updated_at').notNull().defaultNow(),
});

// ------------------------------------------------------------- spec section 8

export const accounts = pgTable('accounts', {
  id: uuid('id').primaryKey().defaultRandom(),
  address: bytea('address').notNull().unique(),
  number: char('number', { length: 8 }).unique(),
  devicePubkey: bytea('device_pubkey'),
  tier: smallint('tier').notNull().default(0),
  frozen: boolean('frozen').notNull().default(false),
  createdAt: createdAt(),
});

export const cards = pgTable('cards', {
  id: uuid('id').primaryKey().defaultRandom(),
  accountId: uuid('account_id')
    .notNull()
    .references(() => accounts.id),
  provider: text('provider').notNull(),
  providerCardId: text('provider_card_id').unique(),
  cardRef: bytea('card_ref').unique(),
  status: text('status').notNull(),
  last4: char('last4', { length: 4 }),
});

/**
 * BACKLOG 108: the izipay card_type actually issued, one row per card (kept beside `cards` so the spec section 8 table
 * stays exactly as specified). A card without a row predates the choice and is the default type.
 */
export const cardTypes = pgTable('card_types', {
  cardId: uuid('card_id')
    .primaryKey()
    .references(() => cards.id),
  cardType: text('card_type').notNull(),
});

/** Issue fee design 10: the seven card payment statuses. `invoiced`, `deposited`, `processing` and `review` are open. */
export const CARD_PAYMENT_STATUSES = [
  'invoiced',
  'deposited',
  'processing',
  'done',
  'expired',
  'refunded',
  'review',
] as const;
export type CardPaymentStatus = (typeof CARD_PAYMENT_STATUSES)[number];
export const CARD_PAYMENT_OPEN = ['invoiced', 'deposited', 'processing', 'review'] as const;
const OPEN_SQL = sql.raw(`status in (${CARD_PAYMENT_OPEN.map((x) => `'${x}'`).join(', ')})`);

/**
 * Issue fee design 3-4: an izipay invoice (card issue or manual top-up) the user's own account pays through Relay.
 * Never paid by a server key. One open issue per account and one open top-up per card (partial unique indexes).
 */
export const cardPayments = pgTable(
  'card_payments',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    accountId: uuid('account_id')
      .notNull()
      .references(() => accounts.id),
    /** Null for an issue until the card is written. */
    cardId: uuid('card_id').references(() => cards.id),
    kind: text('kind').notNull(),
    status: text('status').notNull(),
    /** USD micros izipay is asked to charge (issue fee, or the top-up amount A). */
    amount: units('amount').notNull(),
    /** USD micros that reach the card (top-up only). */
    onCardAmount: units('on_card_amount'),
    /** Hyvra fee (USDC micros): the gross fee due on this row (before any credit), and what its landed build paid. */
    feeDue: units('fee_due').notNull().default('0'),
    feePaid: units('fee_paid').notNull().default('0'),
    /** izipay pay network: bsc (usdtbsc) or tron (usdttrc20). */
    network: text('network').notNull(),
    izipayCardId: text('izipay_card_id'),
    izipayTopupId: text('izipay_topup_id'),
    /** izipay payment (invoice) id. */
    paymentId: text('payment_id').notNull(),
    payAddress: text('pay_address').notNull(),
    /** izipay invoice amount as izipay wrote it (decimal string of the invoice token). */
    payAmount: text('pay_amount').notNull(),
    invoiceExpiresAt: ts('invoice_expires_at').notNull(),
    emailSlot: smallint('email_slot'),
    /** USDC micros the user agreed to at most (top-up). */
    maxTotal: units('max_total'),
    error: text('error'),
    /** The Relay refund log that settled this row as refunded (one log settles at most one row: unique index). */
    refundTxHash: text('refund_tx_hash'),
    refundLogIndex: integer('refund_log_index'),
    createdAt: createdAt(),
    updatedAt: ts('updated_at').notNull().defaultNow(),
    doneAt: ts('done_at'),
  },
  (t) => [
    isInt('card_payments_amount', t.amount),
    isInt('card_payments_on_card', t.onCardAmount),
    isInt('card_payments_fee_due', t.feeDue),
    isInt('card_payments_fee_paid', t.feePaid),
    isInt('card_payments_max_total', t.maxTotal),
    check('card_payments_kind_chk', sql`${t.kind} in ('issue', 'topup')`),
    check(
      'card_payments_status_chk',
      sql.raw(`status in (${CARD_PAYMENT_STATUSES.map((x) => `'${x}'`).join(', ')})`),
    ),
    check('card_payments_network_chk', sql`${t.network} in ('bsc', 'tron')`),
    check('card_payments_topup_card_chk', sql`${t.kind} = 'issue' or ${t.cardId} is not null`),
    uniqueIndex('card_payments_payment_id_uq').on(t.paymentId),
    uniqueIndex('card_payments_refund_log_uq').on(t.refundTxHash, t.refundLogIndex),
    uniqueIndex('card_payments_open_issue_uq').on(t.accountId).where(sql`kind = 'issue' and ${OPEN_SQL}`),
    uniqueIndex('card_payments_open_topup_uq').on(t.cardId).where(sql`kind = 'topup' and ${OPEN_SQL}`),
    index('card_payments_status_idx').on(t.status),
  ],
);

/**
 * Every user operation built for a card payment, recorded BEFORE it leaves the server. All builds of one payment share
 * the account nonce, so at most one lands. result: landed, reverted, dead, or null while unresolved.
 */
export const cardPayOps = pgTable(
  'card_pay_ops',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    paymentId: uuid('payment_id')
      .notNull()
      .references(() => cardPayments.id),
    userOpHash: bytea('user_op_hash').notNull(),
    nonce: units('nonce').notNull(),
    relayRequestId: text('relay_request_id').notNull(),
    /** USDC micros the operation sends to the Relay depository. */
    amountIn: units('amount_in').notNull(),
    /** USDC micros the operation sends to FeeSplitter (0 for issue). */
    fee: units('fee').notNull().default('0'),
    result: text('result'),
    txHash: bytea('tx_hash'),
    createdAt: createdAt(),
  },
  (t) => [
    isInt('card_pay_ops_nonce', t.nonce),
    isInt('card_pay_ops_amount_in', t.amountIn),
    isInt('card_pay_ops_fee', t.fee),
    check(
      'card_pay_ops_result_chk',
      sql`${t.result} is null or ${t.result} in ('landed', 'reverted', 'dead')`,
    ),
    uniqueIndex('card_pay_ops_hash_uq').on(t.userOpHash),
    uniqueIndex('card_pay_ops_relay_uq').on(t.relayRequestId),
    index('card_pay_ops_payment_idx').on(t.paymentId),
  ],
);

/** Design 8: which team email (slot, and sha256 of the lower-case email) a card was issued under. Never the email. */
export const cardEmails = pgTable('card_emails', {
  cardId: uuid('card_id')
    .primaryKey()
    .references(() => cards.id),
  slot: smallint('slot').notNull(),
  emailHash: bytea('email_hash').notNull(),
});

export const RELOAD_STATUS = ['open', 'filled', 'refunded'] as const;
export const reloadOrders = pgTable(
  'reload_orders',
  {
    /** The escrow's on-chain order id. */
    id: bigint('id', { mode: 'bigint' }).primaryKey(),
    accountId: uuid('account_id')
      .notNull()
      .references(() => accounts.id),
    cardId: uuid('card_id').references(() => cards.id),
    /** USDC micros. */
    amount: units('amount').notNull(),
    /** USDC micros. */
    fee: units('fee').notNull(),
    status: text('status').notNull(),
    providerRef: text('provider_ref'),
    auto: boolean('auto').notNull().default(false),
    openedTx: bytea('opened_tx'),
    settledTx: bytea('settled_tx'),
    deadline: ts('deadline').notNull(),
  },
  (t) => [
    isInt('reload_orders_amount', t.amount),
    isInt('reload_orders_fee', t.fee),
    index('reload_orders_account_idx').on(t.accountId),
    index('reload_orders_status_idx').on(t.status),
  ],
);

export const cardTxns = pgTable(
  'card_txns',
  {
    id: text('id').primaryKey(),
    cardId: uuid('card_id')
      .notNull()
      .references(() => cards.id),
    at: ts('at').notNull(),
    /** Micros of `currency`. */
    amount: units('amount').notNull(),
    currency: char('currency', { length: 3 }).notNull(),
    mcc: char('mcc', { length: 4 }),
    merchant: text('merchant'),
    status: text('status').notNull(),
    eligible: boolean('eligible').notNull().default(false),
  },
  (t) => [isInt('card_txns_amount', t.amount), index('card_txns_card_at_idx').on(t.cardId, t.at)],
);

export const cardBalances = pgTable(
  'card_balances',
  {
    cardId: uuid('card_id')
      .notNull()
      .references(() => cards.id),
    at: ts('at').notNull(),
    /** USD micros. */
    balance: units('balance').notNull(),
  },
  (t) => [primaryKey({ columns: [t.cardId, t.at] }), isInt('card_balances_balance', t.balance)],
);

export const rewardPrefs = pgTable('reward_prefs', {
  accountId: uuid('account_id')
    .primaryKey()
    .references(() => accounts.id),
  /** {"HYPE":50,"USDC":50}: whole percentages summing to 100. */
  mix: jsonb('mix').notNull(),
  updatedAt: ts('updated_at').notNull().defaultNow(),
});

export const hyperLinks = pgTable('hyper_links', {
  accountId: uuid('account_id')
    .primaryKey()
    .references(() => accounts.id),
  hyperAddress: bytea('hyper_address'),
  sig: bytea('sig'),
  linkedAt: ts('linked_at'),
  pendingAddress: bytea('pending_address'),
  pendingUntil: ts('pending_until'),
});

export const eligibility = pgTable('eligibility', {
  accountId: uuid('account_id')
    .primaryKey()
    .references(() => accounts.id),
  stockOk: boolean('stock_ok').notNull().default(false),
  countryIp: char('country_ip', { length: 2 }),
  residenceSig: bytea('residence_sig'),
  checkedAt: ts('checked_at'),
});

export const EPOCH_STATUS = ['draft', 'posted', 'vetoed', 'final'] as const;
export const epochs = pgTable(
  'epochs',
  {
    epoch: integer('epoch').primaryKey(),
    /** USD micros. */
    poolUsd: units('pool_usd'),
    /** USD micros. */
    demandUsd: units('demand_usd'),
    /** 1e18 fixed point. */
    scale: units('scale'),
    status: text('status').notNull(),
    /** `sha256:<hex>` of the epoch file in `epoch_files` (Rule zero: no IPFS). */
    publishedCid: text('published_cid'),
  },
  (t) => [
    isInt('epochs_pool_usd', t.poolUsd),
    isInt('epochs_demand_usd', t.demandUsd),
    isInt('epochs_scale', t.scale),
  ],
);

export const epochRoutes = pgTable(
  'epoch_routes',
  {
    epoch: integer('epoch').notNull(),
    /** elysium:HYPE | elysium:kHYPE | elysium:USDC | hypercore:USDC | hyperevm:<token> */
    route: text('route').notNull(),
    /** USD micros. */
    usd: units('usd').notNull(),
    /** Base units of the route's asset (wei for HYPE/kHYPE, micros for USDC). */
    units: units('units').notNull(),
    /** USD micros per one whole asset unit. */
    execPrice: units('exec_price'),
    tx: bytea('tx'),
    root: bytea('root'),
  },
  (t) => [
    primaryKey({ columns: [t.epoch, t.route] }),
    isInt('epoch_routes_usd', t.usd),
    isInt('epoch_routes_units', t.units),
    isInt('epoch_routes_exec_price', t.execPrice),
  ],
);

export const LEAF_STATUS = ['posted', 'claimed', 'delivered', 'fallback'] as const;
export const rewardLeaves = pgTable(
  'reward_leaves',
  {
    epoch: integer('epoch').notNull(),
    accountId: uuid('account_id')
      .notNull()
      .references(() => accounts.id),
    route: text('route').notNull(),
    /** USD micros. */
    usd: units('usd').notNull(),
    /** Base units of the route's asset. */
    units: units('units').notNull(),
    status: text('status').notNull(),
    ref: text('ref'),
  },
  (t) => [
    primaryKey({ columns: [t.epoch, t.accountId, t.route] }),
    isInt('reward_leaves_usd', t.usd),
    isInt('reward_leaves_units', t.units),
  ],
);

export const floats = pgTable(
  'floats',
  {
    chain: text('chain').notNull(),
    asset: text('asset').notNull(),
    /** Base units of `asset`. */
    balance: units('balance').notNull(),
    at: ts('at').notNull(),
  },
  (t) => [isInt('floats_balance', t.balance), index('floats_chain_asset_at_idx').on(t.chain, t.asset, t.at)],
);

export const riskEvents = pgTable(
  'risk_events',
  {
    id: bigserial('id', { mode: 'bigint' }).primaryKey(),
    accountId: uuid('account_id'),
    kind: text('kind').notNull(),
    detail: jsonb('detail'),
    action: text('action'),
    at: ts('at').notNull().defaultNow(),
  },
  (t) => [index('risk_events_kind_at_idx').on(t.kind, t.at)],
);

// ------------------------------------------------------------- additions (new tables only)

// Todo 09: passkeys and the sponsor budget. passkeys.id equals accounts.id for the same account (todo 10 links them).
export const passkeys = pgTable(
  'passkeys',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    credentialId: text('credential_id').notNull(),
    rpId: text('rp_id').notNull(),
    pubX: text('pub_x').notNull(),
    pubY: text('pub_y').notNull(),
    /** Uncompressed SEC1 point 0x04 || x || y (65 bytes), the spec's accounts.device_pubkey. */
    devicePubkey: text('device_pubkey').notNull(),
    counter: integer('counter').notNull().default(0),
    /** Kernel account address from factory.getAddress (eth_call), lowercase. */
    address: text('address').notNull(),
    salt: numeric('salt', { precision: 78, scale: 0 }).notNull().default('0'),
    deployedAt: ts('deployed_at'),
    createdAt: createdAt(),
  },
  (t) => [
    uniqueIndex('passkeys_credential_id_uq').on(t.credentialId),
    index('passkeys_address_idx').on(t.address),
  ],
);

/** One row per sponsored UserOp: reserved before send, settled to the actual cost on receipt, released if never mined. */
export const sponsorSpend = pgTable(
  'sponsor_spend',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    prepId: text('prep_id').notNull(),
    accountId: text('account_id').notNull(),
    purpose: text('purpose').notNull(),
    day: date('day').notNull(),
    userOpHash: text('user_op_hash'),
    /** The paymaster signature's validUntil (ind1-M1): an unmined op is released only after it; null = unknown. */
    validUntil: ts('valid_until'),
    status: text('status', { enum: ['reserved', 'settled', 'released'] }).notNull(),
    reservedMicros: bigint('reserved_micros', { mode: 'bigint' }).notNull(),
    actualMicros: bigint('actual_micros', { mode: 'bigint' }),
    hypeUsdMicros: bigint('hype_usd_micros', { mode: 'bigint' }).notNull(),
    createdAt: createdAt(),
    updatedAt: ts('updated_at').notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex('sponsor_spend_prep_uq').on(t.prepId),
    uniqueIndex('sponsor_spend_hash_uq').on(t.userOpHash),
    index('sponsor_spend_account_day_idx').on(t.accountId, t.day),
    index('sponsor_spend_status_idx').on(t.status),
  ],
);

/** Budget rows locked FOR UPDATE: key 'total' (all time) and one per UTC day 'YYYY-MM-DD'. */
export const sponsorBudget = pgTable('sponsor_budget', {
  key: text('key').primaryKey(),
  spentMicros: bigint('spent_micros', { mode: 'bigint' }).notNull().default(sql`0`),
  reservedMicros: bigint('reserved_micros', { mode: 'bigint' }).notNull().default(sql`0`),
  updatedAt: ts('updated_at').notNull().defaultNow(),
});

/** Server-side sessions. The cookie holds a random token; only its sha256 is stored. */
export const sessions = pgTable(
  'sessions',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    /** Null for an admin SIWE session (an EOA, not a Hyvra account). */
    accountId: uuid('account_id').references(() => accounts.id, { onDelete: 'cascade' }),
    kind: text('kind').notNull(),
    /** Lowercase 0x address: the account's, or the admin EOA's. */
    address: text('address').notNull(),
    tokenHash: text('token_hash').notNull().unique(),
    createdAt: createdAt(),
    expiresAt: ts('expires_at').notNull(),
    /** Last passkey assertion + 5 min (freshProcedure). */
    freshUntil: ts('fresh_until'),
    userAgent: text('user_agent'),
    ipHash: text('ip_hash'),
  },
  (t) => [
    check('sessions_kind_chk', sql`${t.kind} in ('user', 'admin')`),
    index('sessions_account_idx').on(t.accountId),
  ],
);

export const kv = pgTable('kv', {
  key: text('key').primaryKey(),
  value: jsonb('value').notNull(),
  updatedAt: ts('updated_at').notNull().defaultNow(),
});

export const auditLog = pgTable(
  'audit_log',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    actor: text('actor'),
    action: text('action').notNull(),
    subject: text('subject'),
    details: jsonb('details'),
    createdAt: createdAt(),
  },
  (t) => [index('audit_log_action_idx').on(t.action)],
);

/** Card supplier webhooks, deduplicated by provider event id (used by todo 11). */
export const cardWebhookEvents = pgTable(
  'card_webhook_events',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    providerScope: text('provider_scope').notNull().default(''),
    providerEventId: text('provider_event_id').notNull(),
    eventAt: ts('event_at'),
    payloadHash: text('payload_hash').notNull(),
    type: text('type'),
    payload: jsonb('payload'),
    processedAt: ts('processed_at'),
    error: text('error'),
  },
  (t) => [uniqueIndex('card_webhook_events_uq').on(t.providerScope, t.providerEventId)],
);

/** Card supplier operations with a lease, so a crashed worker's operation is retried once (used by todo 11). */
export const cardOperations = pgTable(
  'card_operations',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    cardId: uuid('card_id').references(() => cards.id),
    accountId: uuid('account_id')
      .notNull()
      .references(() => accounts.id),
    reloadOrderId: bigint('reload_order_id', { mode: 'bigint' }),
    kind: text('kind').notNull(),
    /** USD micros. */
    amount: units('amount'),
    providerTxnId: text('provider_txn_id'),
    status: text('status').notNull(),
    leaseUntil: ts('lease_until'),
    attempts: integer('attempts').notNull().default(0),
    error: text('error'),
    createdAt: createdAt(),
    updatedAt: ts('updated_at').notNull().defaultNow(),
  },
  (t) => [
    isInt('card_operations_amount', t.amount),
    index('card_operations_status_lease_idx').on(t.status, t.leaseUntil),
  ],
);

/**
 * Every log the indexer applied. The unique key makes a second apply a no-op; `undo` is the journal that rolls the
 * row changes back when a reorg removes the block (cleared once the block is far behind the head).
 */
export const indexedLogs = pgTable(
  'indexed_logs',
  {
    chainId: integer('chain_id').notNull(),
    blockNumber: bigint('block_number', { mode: 'number' }).notNull(),
    blockHash: text('block_hash').notNull(),
    logIndex: integer('log_index').notNull(),
    txHash: text('tx_hash').notNull(),
    contract: text('contract').notNull(),
    event: text('event').notNull(),
    appliedAt: ts('applied_at').notNull().defaultNow(),
    undo: jsonb('undo'),
  },
  (t) => [
    uniqueIndex('indexed_logs_uq').on(t.chainId, t.txHash, t.logIndex),
    index('indexed_logs_block_idx').on(t.chainId, t.blockNumber),
  ],
);

export const notifications = pgTable(
  'notifications',
  {
    id: bigserial('id', { mode: 'bigint' }).primaryKey(),
    accountId: uuid('account_id')
      .notNull()
      .references(() => accounts.id),
    kind: text('kind').notNull(),
    body: jsonb('body').notNull(),
    readAt: ts('read_at'),
    at: ts('at').notNull().defaultNow(),
  },
  (t) => [index('notifications_account_at_idx').on(t.accountId, t.at)],
);

/** The leaves file of each epoch (Rule zero: kept in Postgres, served by the API; root hash on chain). */
export const epochFiles = pgTable('epoch_files', {
  epoch: integer('epoch').primaryKey(),
  sha256: text('sha256').notNull(),
  body: jsonb('body').notNull(),
  createdAt: createdAt(),
});

// Todo 12: auto-reload rules, one per account. Amounts in USDC micros (integer numeric). The session key is stored only
// encrypted (AES-256-GCM, AAD bound to the account); session_key_enc is cleared once the on-chain uninstall confirms.
export const AUTORELOAD_STATUS = ['pending', 'active', 'cleared', 'expired'] as const;
export const autoreloadRules = pgTable(
  'autoreload_rules',
  {
    accountId: uuid('account_id')
      .primaryKey()
      .references(() => accounts.id),
    cardId: uuid('card_id')
      .notNull()
      .references(() => cards.id),
    floor: units('floor').notNull(),
    target: units('target').notNull(),
    dailyCap: units('daily_cap').notNull(),
    maxPerReload: units('max_per_reload').notNull(),
    sessionKeyAddress: bytea('session_key_address').notNull(),
    sessionKeyEnc: text('session_key_enc'),
    expiresAt: ts('expires_at').notNull(),
    installedTx: bytea('installed_tx'),
    status: text('status', { enum: AUTORELOAD_STATUS }).notNull(),
    /** The keeper's in-flight session-key UserOp (orderRef and userOpHash), cleared when it settles. */
    pendingOrderRef: bytea('pending_order_ref'),
    pendingOpHash: bytea('pending_op_hash'),
    pendingAt: ts('pending_at'),
    /** Last pass skip reason (for autoreload.get and the logs) and the one-shot notices already sent. */
    lastSkip: text('last_skip'),
    expiryNoticeAt: ts('expiry_notice_at'),
    pausedNoticeAt: ts('paused_notice_at'),
    updatedAt: ts('updated_at').notNull().defaultNow(),
  },
  (t) => [
    isInt('autoreload_rules_floor', t.floor),
    isInt('autoreload_rules_target', t.target),
    isInt('autoreload_rules_daily_cap', t.dailyCap),
    isInt('autoreload_rules_max_per_reload', t.maxPerReload),
    index('autoreload_rules_status_idx').on(t.status),
  ],
);

// Todo 15: HyperCore usdSend deliveries, one row per (epoch, account). The row (with nonce_ms) is written BEFORE the
// send, so a retry reuses the same nonce and a second run sends nothing. Amounts are USDC micros.
export const HL_DELIVERY_STATUS = ['pending', 'sent', 'confirmed', 'fallback'] as const;
export const hlDeliveries = pgTable(
  'hl_deliveries',
  {
    epoch: integer('epoch').notNull(),
    accountId: uuid('account_id')
      .notNull()
      .references(() => accounts.id),
    destination: bytea('destination'),
    /** USDC micros of the leaf; the sent part is `amount - remainder`. */
    amount: units('amount').notNull(),
    /** Micros cut by the HyperCore amount format (HL_USD_DECIMALS), paid as USDC credit. */
    remainder: units('remainder').notNull().default('0'),
    /** New-account fee reserved against HL_ACTIVATION_BUDGET_MICROS (0 for an existing HyperCore account). */
    activationMicros: units('activation_micros').notNull().default('0'),
    nonceMs: bigint('nonce_ms', { mode: 'number' }).notNull(),
    attempts: smallint('attempts').notNull().default(0),
    status: text('status').notNull(),
    hlHash: text('hl_hash'),
    lastError: text('last_error'),
    createdAt: createdAt(),
    updatedAt: ts('updated_at').notNull().defaultNow(),
  },
  (t) => [
    primaryKey({ columns: [t.epoch, t.accountId] }),
    isInt('hl_deliveries_amount', t.amount),
    isInt('hl_deliveries_remainder', t.remainder),
    isInt('hl_deliveries_activation', t.activationMicros),
    check('hl_deliveries_status_chk', sql`${t.status} in ('pending', 'sent', 'confirmed', 'fallback')`),
    index('hl_deliveries_status_idx').on(t.status),
  ],
);

// ------------------------------------------------------------- todo 16 (risk)

/** OFAC SDN digital currency addresses (EVM form), lowercase 0x. Replaced as one set on each refresh. */
export const sanctionedAddresses = pgTable('sanctioned_addresses', {
  address: bytea('address').primaryKey(),
  /** sha256 of the downloaded list, and the list's own publish date (YYYY-MM-DD). */
  listSha256: text('list_sha256').notNull(),
  listDate: text('list_date').notNull(),
  source: text('source').notNull().default('ofac-sdn'),
  refreshedAt: ts('refreshed_at').notNull().defaultNow(),
});

/** One row, id 'card': which card program takes new cards, and whether card orders are paused. */
export const programState = pgTable(
  'program_state',
  {
    id: text('id').primaryKey(),
    active: text('active').notNull().default('primary'),
    ordersPaused: boolean('orders_paused').notNull().default(false),
    bin: text('bin'),
    note: text('note').notNull().default(''),
    updatedAt: ts('updated_at').notNull().defaultNow(),
  },
  (t) => [check('program_state_active_chk', sql`${t.active} in ('primary', 'backup', 'paused')`)],
);

// ------------------------------------------------------------- BACKLOG 42 (R4 inflow screening)

/**
 * USDC Transfer logs into a known Hyvra account, written by the indexer (reorg-safe through its undo journal).
 * R4 screens the senders with `at >= now - 24 h`: a window by block TIMESTAMP, never by block count (chain-facts F32).
 */
export const usdcInflows = pgTable(
  'usdc_inflows',
  {
    chainId: integer('chain_id').notNull(),
    txHash: text('tx_hash').notNull(),
    logIndex: integer('log_index').notNull(),
    blockNumber: bigint('block_number', { mode: 'number' }).notNull(),
    fromAddress: bytea('from_address').notNull(),
    toAddress: bytea('to_address').notNull(),
    /** USDC micros. */
    amount: units('amount').notNull(),
    /** Block timestamp of the transfer. */
    at: ts('at').notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.chainId, t.txHash, t.logIndex] }),
    isInt('usdc_inflows_amount', t.amount),
    index('usdc_inflows_to_at_idx').on(t.toAddress, t.at),
  ],
);

// ------------------------------------------------------------- todo 17 (pay, statements, fund)

/**
 * USDC transfers into or out of a Hyvra account, indexed for statements (pay_in, pay_out, fund_in). Transfers with the
 * program's own contracts (escrow, distributor, vault) are not stored here: reload_orders and reward_leaves cover them.
 * Only blocks at or below head - confirmations are indexed, so a row is never rolled back.
 */
export const accountTransfers = pgTable(
  'account_transfers',
  {
    chainId: integer('chain_id').notNull(),
    txHash: text('tx_hash').notNull(),
    logIndex: integer('log_index').notNull(),
    accountId: uuid('account_id')
      .notNull()
      .references(() => accounts.id),
    kind: text('kind').notNull(),
    counterparty: bytea('counterparty').notNull(),
    /** USDC micros, always positive; `kind` gives the sign. */
    amount: units('amount').notNull(),
    blockNumber: bigint('block_number', { mode: 'number' }).notNull(),
    at: ts('at').notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.chainId, t.txHash, t.logIndex, t.accountId] }),
    isInt('account_transfers_amount', t.amount),
    check('account_transfers_kind_chk', sql`${t.kind} in ('pay_in', 'pay_out', 'fund_in')`),
    index('account_transfers_account_at_idx').on(t.accountId, t.at),
  ],
);
