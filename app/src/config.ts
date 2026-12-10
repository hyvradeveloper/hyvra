import { z } from 'zod';

// Every environment read in the app lives in this file (check-layout fails on process.env elsewhere).
// Later todos add keys here, one block each.

const csv = z
  .string()
  .default('')
  .transform((value) =>
    value
      .split(',')
      .map((part) => part.trim())
      .filter(Boolean),
  );
const boolean = (defaultValue: boolean) =>
  z
    .enum(['true', 'false'])
    .default(String(defaultValue) as 'true' | 'false')
    .transform((value) => value === 'true');
const hexKey32 = z.string().regex(/^(0x)?[0-9a-fA-F]{64}$/);
const optionalHexKey32 = z.union([hexKey32, z.literal('')]).default('');
const address = z.string().regex(/^0x[0-9a-fA-F]{40}$/);
const optionalAddress = z.union([address, z.literal('')]).default('');
/** One izipay cardholder email slot: its 1-based position in the list is the number users see (design 8). */
export type CardholderEmail = { slot: number; email: string; active: boolean };
const EMAIL_RE = /^[^\s@,]+@[^\s@,]+\.[^\s@,]+$/;
/** Ordered, append-only comma list; a leading `-` retires an entry (keeps its number, no new cards). */
const cardholderEmailList = z
  .string()
  .default('')
  .transform((value, ctx): CardholderEmail[] => {
    const parts = value.split(',').map((p) => p.trim());
    if (parts.length === 1 && parts[0] === '') return [];
    const seen = new Set<string>();
    const out: CardholderEmail[] = [];
    for (const [i, raw] of parts.entries()) {
      const active = !raw.startsWith('-');
      const email = active ? raw : raw.slice(1).trim();
      const key = email.toLowerCase();
      if (email.length > 254 || !EMAIL_RE.test(email) || seen.has(key)) {
        ctx.addIssue({ code: 'custom', message: 'invalid or repeated entry' });
        return z.NEVER;
      }
      seen.add(key);
      out.push({ slot: i + 1, email, active });
    }
    return out;
  });
const micros = (defaultValue: bigint) => z.coerce.bigint().nonnegative().default(defaultValue);
/** A chain id from a fixed allow list (anything else, such as another project's chain, is refused at boot). */
const chainId = (defaultId: number, allowed: readonly number[]) =>
  z.coerce
    .number()
    .int()
    .refine((id) => allowed.includes(id), { message: `chain id must be one of ${allowed.join(', ')}` })
    .default(defaultId);

export const ALLOWED_CHAIN_IDS = [99901, 99801, 31337] as const;
export const ALLOWED_HYPEREVM_CHAIN_IDS = [999, 998, 31337, 31338] as const;

const envSchema = z
  .object({
    NODE_ENV: z.enum(['development', 'production', 'test']).default('development'),
    ROLE: z.enum(['api', 'worker', 'migrate']).default('api'),
    PORT: z.coerce.number().int().min(1).max(65535).default(8080),
    LOG_LEVEL: z.enum(['trace', 'debug', 'info', 'warn', 'error', 'fatal', 'silent']).default('info'),
    DATABASE_URL: z.string().min(1).default('postgres://localhost/hyvra_dev'),
    TEST_DATABASE_URL: z.string().default(''),
    REDIS_URL: z.string().min(1).default('redis://127.0.0.1:6379'),
    /** Browser origins allowed for CORS and for /trpc mutations (CSRF). Production must set it. */
    CORS_ORIGINS: z
      .string()
      .default('http://localhost:7000,http://localhost:3000')
      .transform((value) =>
        value
          .split(',')
          .map((part) => part.trim())
          .filter(Boolean),
      ),
    APP_VERSION: z.string().default('0.0.0'),

    /** Chain the app talks to: Elysium 99901, testnet 99801, or the local fork 31337. */
    CHAIN_ID: chainId(99901, ALLOWED_CHAIN_IDS),
    /** The HyperEVM side (same-address account, later routes): 999, testnet 998 or the local fork 31337. */
    HYPEREVM_CHAIN_ID: chainId(999, ALLOWED_HYPEREVM_CHAIN_IDS),
    /** Ordered RPC endpoints for CHAIN_ID. Empty: only PUBLIC_RPC_URL is used. */
    RPC_URLS: csv,
    PUBLIC_RPC_URL: z.string().default('https://rpc.elysium.kinetiq.xyz'),

    KEEPER_PRIVATE_KEY: optionalHexKey32,

    /**
     * Believe the last X-Forwarded-For hop (the one Caddy sets) from a loopback peer only; CF-Connecting-IP and
     * True-Client-IP are never read (F11, F24). false: socket address only.
     */
    TRUST_PROXY: boolean(true),
    /** Webhook for push alerts (Slack or Discord style). Empty: alerts only go to the logs. */
    ALERT_WEBHOOK_URL: z.string().default(''),

    // Todo 09: passkey Kernel accounts, sponsored UserOps, bundler. Addresses: docs chain-facts (2026-12-07).
    ELYSIUM_CHAIN_ID: chainId(99901, ALLOWED_CHAIN_IDS),
    KERNEL_FACTORY_ADDRESS: address.default('0x2577507b78c2008Ff367261CB6285d44ba5eF2E9'),
    ENTRYPOINT_ADDRESS: address.default('0x0000000071727De22E5E9d8BAf0edAc6f37da032'),
    /** ZeroDev WebAuthn validator for Kernel v3.3. No default: required for the production api. */
    WEBAUTHN_VALIDATOR_ADDRESS: optionalAddress,
    /** true: the validator checks P-256 with the RIP-7212 precompile (present on 99901/99801); false: the Solidity verifier. */
    WEBAUTHN_USE_PRECOMPILE: boolean(true),
    WEBAUTHN_RP_ID: z.string().min(1).default('localhost'),
    WEBAUTHN_ORIGINS: csv,
    BUNDLER_MODE: z.enum(['pimlico', 'alto']).default('alto'),
    ALTO_URL: z.string().default('http://127.0.0.1:4337'),
    PIMLICO_API_KEY: z.string().default(''),
    /** Pimlico bundler/paymaster base URL (no path). The fork points it at its sponsor proxy; https only in production. */
    PIMLICO_BASE_URL: z.string().url().default('https://api.pimlico.io'),
    SPONSOR_TOTAL_BUDGET_USD_MICROS: micros(50_000_000n),
    SPONSOR_DAILY_BUDGET_USD_MICROS: micros(25_000_000n),
    SPONSOR_PER_ACCOUNT_DAILY_OPS: z.coerce.number().int().nonnegative().default(20),
    /**
     * SR-M1: per sponsored op caps. Gas = all UserOp gas limits plus the paymaster allowance; USD = the reserved
     * max cost at the sponsor's HYPE price. A bigger op is built unsponsored (the user pays gas in HYPE).
     */
    SPONSOR_MAX_OP_GAS: z.coerce.number().int().min(300_000).max(30_000_000).default(3_000_000),
    SPONSOR_MAX_OP_USD_MICROS: micros(250_000n),
    /** SR-M1: USD one account may hold or spend in sponsored gas per UTC day (reserved, unsent ops count). */
    SPONSOR_PER_ACCOUNT_DAILY_USD_MICROS: micros(1_000_000n),
    /**
     * BACKLOG 56: minutes after a refunded reload during which the sponsor will not pay for another reload open from
     * that account (global-cap griefing). 0 turns the cooldown off; the one-open-order rule always applies.
     */
    SPONSOR_RELOAD_REFUND_COOLDOWN_MIN: z.coerce.number().int().min(0).max(1440).default(60),
    /** HYPE price used for sponsor cost until todo 14's guarded price source lands (startup warning). */
    SPONSOR_HYPE_USD_MICROS: micros(60_000_000n),

    // Todo 10: API auth, sessions, indexer, worker jobs.
    /** Admin EOAs (SIWE login); compared lowercase. Empty: no admin can sign in. */
    ADMIN_ADDRESSES: csv,
    /** SIWE domains accepted for admin login (the site's host). */
    SIWE_ALLOWED_DOMAINS: csv,
    /** Secure flag on the session cookie. Must be true in production. */
    COOKIE_SECURE: boolean(false),
    /** Deployed Hyvra contracts on CHAIN_ID (deployments record of todo 08). Empty: that contract is not indexed. */
    RELOAD_ESCROW_ADDRESS: optionalAddress,
    REWARD_DISTRIBUTOR_ADDRESS: optionalAddress,
    REWARD_VAULT_ADDRESS: optionalAddress,
    FEE_SPLITTER_ADDRESS: optionalAddress,
    HYPER_REGISTRY_ADDRESS: optionalAddress,
    NUMBER_REGISTRY_ADDRESS: optionalAddress,
    AUTORELOAD_POLICY_ADDRESS: optionalAddress,
    /** Phase 2: the staking handler is registered only when this is set. */
    STAKING_ADDRESS: optionalAddress,
    /** The $HYVR token. Optional and never required: the token bot writes it on launch day; status.public shows it. */
    HYVR_TOKEN_ADDRESS: optionalAddress,
    /** USDC and kHYPE on Elysium: docs chain-facts (checked 2026-12-07). */
    USDC_ADDRESS: address.default('0xb47c4C8F73F009CC0C0d3f92B388d13E293F0B65'),
    KHYPE_ADDRESS: address.default('0x248888d396a546a69a188f3deb476964e581e9d0'),
    /** First block to index (the deployment block of the first Hyvra contract). */
    DEPLOY_BLOCK: z.coerce.number().int().nonnegative().default(0),
    /** Blocks behind head before a log is final; newer logs are applied provisionally with an undo journal. */
    INDEXER_CONFIRMATIONS: z.coerce.number().int().min(0).max(64).default(2),
    /** Largest getLogs block range; halves down to MIN_CHUNK on a range error. */
    LOG_CHUNK: z.coerce.number().int().min(1).max(100_000).default(2000),
    /** Worker jobs to run (comma list). Empty: every job in the code. An unknown name refuses to start. */
    WORKER_JOBS: csv,

    // Todo 11: card supplier (izipay port), reload filler and refund keeper.
    /** mock: in-process supplier (default until the team confirms the account, BACKLOG 7); live: izipay over HTTPS. */
    IZIPAY_MODE: z.enum(['mock', 'live']).default('mock'),
    /** Live mode only: false refuses card create and reloads before any I/O, so open orders refund (runbook 11). */
    IZIPAY_LIVE_WRITES: boolean(false),
    IZIPAY_BASE_URL: z.string().default(''),
    IZIPAY_ACCOUNT_REF: z
      .string()
      .regex(/^[A-Za-z0-9_-]{1,64}$/)
      .default('default'),
    /** Live issue needs cardholder_email (required by izipay); one operator inbox for every card. Empty: issue refused. */
    IZIPAY_CARDHOLDER_EMAIL: z.string().max(254).default(''),
    /** Issue fee design 8: the team cardholder email pool (ordered, `-` retires). Empty: the single email above, if set. */
    IZIPAY_CARDHOLDER_EMAILS: cardholderEmailList,
    /** Most cards per active email (0 = no cap). Every active email full: new cards pause with an alert. */
    IZIPAY_CARDS_PER_EMAIL: z.coerce.number().int().min(0).max(100_000).default(0),
    /**
     * Unpaid issue invoices still payable, across all accounts (an expired one leaves the count); at the cap new cards
     * pause with one ops alert. Larger than CARD_ISSUE_DAILY_MAX, which counts only paid issues (sybil fill).
     */
    CARD_MAX_UNPAID_INVOICES: z.coerce.number().int().min(0).max(100_000).default(25),
    /** Issue attempts one account may open per UTC day, expired ones included (a sybil cannot fill the shared caps alone). */
    CARD_ISSUE_ACCOUNT_DAILY_MAX: z.coerce.number().int().min(0).max(1_000).default(2),
    /** No card pay build with less than this left on the izipay invoice. */
    CARD_PAY_MIN_INVOICE_LEFT_SEC: z.coerce.number().int().min(60).max(86_400).default(600),
    /** A paid card payment still not issued or credited after this goes to review with a critical alert. */
    CARD_PAY_REVIEW_GRACE_SEC: z.coerce.number().int().min(60).max(604_800).default(1800),
    /** Direct top-up Relay cap: flat micros plus bps of the top-up amount above the invoice. */
    RELAY_TOPUP_MAX_FEE_MICROS: micros(2_500_000n),
    RELAY_TOPUP_MAX_FEE_BPS: z.coerce.number().int().min(0).max(10_000).default(100),
    /** Hyvra fee (the escrow rate) on direct top-ups, paid to FeeSplitter in the same operation. */
    CARD_DIRECT_FEE_ENABLED: boolean(true),
    /** Default izipay card_type for new cards, and the fallback when a chosen type is refused (403 CARD_TYPE_UNAVAILABLE). */
    IZIPAY_CARD_TYPE: z
      .enum(['mastercard_online', 'visa_online', 'mastercard_5556'])
      .default('mastercard_online'),
    /**
     * BACKLOG 108: card types a user may pick at issue (team: Apple Pay AND Mastercard online). mastercard_applepay was
     * closed in the sandbox (403 CARD_TYPE_UNAVAILABLE); a refused pick falls back to IZIPAY_CARD_TYPE.
     */
    IZIPAY_CARD_TYPES: z
      .string()
      .default('mastercard_online,mastercard_applepay')
      .transform((value) =>
        value
          .split(',')
          .map((part) => part.trim())
          .filter(Boolean),
      )
      .pipe(
        z
          .array(z.enum(['mastercard_online', 'mastercard_applepay', 'visa_online', 'mastercard_5556']))
          .min(1),
      ),
    /** izipay top-up fee in basis points, taken from the top-up amount (live plan 2026-12-09: Visa and Apple Pay 2.5%). */
    IZIPAY_TOPUP_FEE_BPS: z.coerce.number().int().min(0).max(2000).default(250),
    /**
     * Top-up invoice network (BACKLOG 111): the top-up is paid by a per-card crypto invoice through Relay, on Tron USDT
     * as the base project does (izipay network fee trc20 $2; bsc $0.10). Never the izipay account balance.
     */
    IZIPAY_TOPUP_NETWORK: z.enum(['trc20', 'bsc']).default('trc20'),
    /** izipay card issue price (live plan 2026-12-09: online card $10), paid by a BSC USDT invoice through Relay. */
    IZIPAY_ISSUE_FEE_MICROS: micros(10_000_000n),
    IZIPAY_API_KEY: z.string().default(''),
    IZIPAY_API_SECRET: z.string().default(''),
    IZIPAY_WEBHOOK_SECRET: z.string().default(''),
    /** Hot key that calls ReloadEscrow.fill, bindCard and refund (the escrow's immutable `filler`). */
    FILLER_PRIVATE_KEY: optionalHexKey32,
    /**
     * The filler never starts a reload with less than this many seconds before the order's deadline. At least 360 and
     * never below FILL_MIN_PAY_REMAINING_SEC: below the pay window every first invoice payment refuses (too_late_to_pay).
     */
    FILL_MIN_REMAINING_SEC: z.coerce.number().int().min(360).max(900).default(600),
    /**
     * F3: least escrow time left (fresh chain read) to send a Relay invoice payment, first or resumed, and again before
     * the deposit. Relay must deliver and izipay credit the card before the order can refund.
     */
    FILL_MIN_PAY_REMAINING_SEC: z.coerce.number().int().min(180).max(900).default(360),
    /** Card transaction and balance pulls per 60 s pass (KEEP-3). */
    CARD_SYNC_MAX_PER_PASS: z.coerce.number().int().min(1).max(500).default(50),
    /**
     * BACKLOG 111: hot key of ReloadEscrow's fixed `settlement` address. It pays auto-reload (escrow) izipay invoices
     * through Relay. Card issue and manual top-ups never use it (the user's account pays). Needed in live mode only with
     * AUTORELOAD_ENABLED=true. Empty: escrow invoices are refused and the orders refund.
     */
    SETTLEMENT_PRIVATE_KEY: optionalHexKey32,
    /** Price-move headroom added to the live Relay fee in the reload quote (micros); unused headroom stays with settlement. */
    RELAY_PAY_HEADROOM_MICROS: micros(50_000n),
    /** Most Relay may take to pay a card issue invoice (micros above the issue price); a dearer quote refuses the issue. */
    RELAY_ISSUE_MAX_FEE_MICROS: micros(2_000_000n),
    /**
     * F7 (move2 review): card issues per UTC day (count) that reached paid (deposit landed or later). At it new cards
     * and issue builds are refused with one ops alert. Unpaid invoices never count (CARD_MAX_UNPAID_INVOICES bounds them).
     * CARD_ISSUE_DAILY_BUDGET_MICROS is still accepted so an old env file boots; nothing reads it (the user pays the issue).
     */
    CARD_ISSUE_DAILY_MAX: z.coerce.number().int().min(0).max(100_000).default(10),
    CARD_ISSUE_DAILY_BUDGET_MICROS: micros(120_000_000n),

    // Todo 13: reward engine (eligible spend, tiers, scaling, mixes). Rule zero: daily runs, caps fixed at deploy.
    /** Base cashback in bps of eligible spend (spec 1.0%). */
    REWARD_BASE_RATE_BPS: z.coerce.number().int().min(0).max(1000).default(100),
    /** Tier 0..3 multipliers in bps: 1.0x, 1.25x, 1.5x, 2.0x (1.0% to 2.0% at the base rate). */
    REWARD_TIER_MULTIPLIER_BPS: z
      .string()
      .regex(/^\d{1,5}(,\d{1,5}){3}$/)
      .default('10000,12500,15000,20000'),
    /** Mix entries allowed per tier 0..3. */
    REWARD_MIX_SLOTS: z
      .string()
      .regex(/^[1-4](,[1-4]){3}$/)
      .default('2,4,4,4'),
    /** MCCs never eligible: money transfer, cash, quasi-cash, securities, gambling (spec names no list: a reported gap). */
    REWARD_EXCLUDED_MCCS: z
      .string()
      .regex(/^(\d{4})?(,\d{4})*$/)
      .default('4829,6010,6011,6012,6050,6051,6211,7995'),
    /** Most USDC (micros) one run pays (Rule zero: 2,000 USDC). */
    REWARD_MAX_PER_RUN_MICROS: micros(2_000_000_000n),
    /** Start of epoch 0's window (ISO 8601, set at deploy). Empty: the engine refuses to compute. */
    LAUNCH_EPOCH_START: z.union([z.iso.datetime({ offset: true }), z.literal('')]).default(''),
    /** Stock-token route: OFF for v1 (Rule zero); no other value is accepted. */
    STOCK_ROUTE: z.enum(['off']).default('off'),
    /** USDC to Hyperliquid (todo 15) shown as offered only when true. */
    HYPERCORE_ROUTE_ENABLED: boolean(false),
    /** A card with no sync for longer than this inside the window uses the spent-reload method. */
    REWARD_FEED_GAP_SEC: z.coerce.number().int().min(60).max(86_400).default(7200),
    // Todo 12: auto-reload keeper (session key, AutoReloadPolicy permission). Defaults live here only.
    /** Global kill: false makes the keeper send nothing (rules stay installed). Off at launch (BACKLOG 118). */
    AUTORELOAD_ENABLED: boolean(false),
    AUTORELOAD_PASS_MS: z.coerce.number().int().min(5_000).max(3_600_000).default(60_000),
    /** Session-key UserOps per pass (KEEP-3). */
    AUTORELOAD_MAX_PER_PASS: z.coerce.number().int().min(1).max(500).default(50),
    /** AES-256-GCM key for stored session keys (32 bytes hex). Empty: auto-reload cannot be turned on. */
    AUTORELOAD_KEY_ENC_KEY: optionalHexKey32,
    /** ZeroDev ECDSA signer module used as the permission's signer (docs chain-facts F12, 99901 and 99801). */
    AUTORELOAD_SIGNER_ADDRESS: address.default('0x6A6F069E2a08c2468e7724Ab3250CdBFBA14D4FF'),
    /** Policy Config.minReload: the smallest auto reload in USDC micros (todo 12 R1: 1 USDC). */
    AUTORELOAD_MIN_RELOAD_MICROS: micros(1_000_000n),
    /** Policy Config.paymaster: session-key UserOps must be sponsored by this paymaster. Empty: install refused. */
    AUTORELOAD_PAYMASTER_ADDRESS: optionalAddress,

    // Todo 14: reward runner (vault draws, Kyber buys behind the TWAP guard, root post, leaves file).
    /** R16: scheduled runs only when true (24 h after LAUNCH_EPOCH_START, then daily); the final run is admin-started. */
    REWARD_RUN_ENABLED: boolean(false),
    /** Vault runner and distributor publisher (one RUNNER role, SECURITY.md Deployment). */
    RUNNER_PRIVATE_KEY: optionalHexKey32,
    /** Distributor publisher if it is a separate key; empty = RUNNER_PRIVATE_KEY. */
    PUBLISHER_PRIVATE_KEY: optionalHexKey32,
    /** RewardVault.swapExecutor: receives HYPE/kHYPE route USDC and sends the Kyber swaps. */
    SWAP_EXECUTOR_PRIVATE_KEY: optionalHexKey32,
    /** One swap per asset unless the route's USD exceeds this; then equal parts (default = the run cap). */
    KHYPE_MAX_PER_SWAP_MICROS: micros(2_000_000_000n),
    /** Spec 6.2: a failing guard is retried every 15 min for up to this long, then the asset is paid in USDC. */
    GUARD_RETRY_WINDOW_SEC: z.coerce.number().int().min(900).max(86_400).default(86_400),
    /** TWAP window of the price guard (60..300 s). */
    GUARD_WINDOW_SEC: z.coerce.number().int().min(60).max(300).default(180),
    /** Shutdown time (ISO 8601); the final run retries its guard until then. Empty: not scheduled. */
    SHUTDOWN_AT: z.union([z.iso.datetime({ offset: true }), z.literal('')]).default(''),

    // Todo 15: HyperCore usdSend delivery (runbook 15). The route stays off until the owner sets the rewards account.
    /** Turns the USDC-to-Hyperliquid route on (also turns HYPERCORE_ROUTE_ENABLED on). Needs HL_REWARDS_KEYSTORE. */
    HL_ROUTE_ENABLED: boolean(false),
    /** mainnet: api.hyperliquid.xyz, signatureChainId 0xa4b1; testnet: api.hyperliquid-testnet.xyz, 0x66eee. */
    HL_NETWORK: z.enum(['mainnet', 'testnet']).default('mainnet'),
    /** Hyperliquid API base URL override (the fork's HyperCore mock). Empty = the HL_NETWORK default; https only in production. */
    HL_API_URL: z.union([z.literal(''), z.string().url()]).default(''),
    /** Encrypted keystore (v3 JSON) of the rewards account; its password is HL_REWARDS_KEYSTORE_PASSWORD below. */
    HL_REWARDS_KEYSTORE: z.string().default(''),
    /**
     * Set in the worker's env by systemd from /etc/hyvra/worker-keystore.env (root 0600, worker unit only, F14); read
     * once and removed from the env.
     */
    HL_REWARDS_KEYSTORE_PASSWORD: z.string().default(''),
    /** Public address of the rewards account (float reads, Relay recipient); must equal the keystore's address. */
    HL_REWARDS_ADDRESS: optionalAddress,
    /** Total USDC (micros) spent on HyperCore new-account fees for the whole life (plans/03: 50 USD). */
    HL_ACTIVATION_BUDGET_MICROS: micros(50_000_000n),
    /** Fee the sender pays on a usdSend to an address with no HyperCore account (chain-facts F30: 1 USDC). */
    HL_ACTIVATION_FEE_MICROS: micros(1_000_000n),
    /** Decimals kept in the usdSend amount string; the cut remainder goes to the USDC fallback credit. */
    HL_USD_DECIMALS: z.coerce.number().int().min(2).max(6).default(6),
    /** Hot key that receives HypercoreUsdc vault draws (the vault's immutable reserveBridge) and bridges them via Relay. */
    RESERVE_BRIDGE_PRIVATE_KEY: optionalHexKey32,
    RELAY_API_URL: z.string().default('https://api.relay.link'),
    /** Relay contracts the reserve bridge may call on 99901 (chain-facts F31), lowercase, comma list. */
    RELAY_ALLOWED_TARGETS: z
      .string()
      .default('0x4cd00e387622c35bddb9b4c962c136462338bc31')
      .transform((v) =>
        v
          .split(',')
          .map((x) => x.trim().toLowerCase())
          .filter(Boolean),
      ),
    // todo 16: risk, geofences, notifier. Country lists are ISO 3166 alpha-2, upper case.
    /** F12: the country database (DB-IP Lite, mmdb) that provision.sh --geoip installs on the box. */
    GEOIP_DB_PATH: z.string().min(1).default('/var/lib/hyvra-geoip/dbip-country-lite.mmdb'),
    /** F12: a database built longer ago than this is stale and the geofence turns off (re-pin provision.sh monthly). */
    GEOIP_MAX_AGE_DAYS: z.coerce.number().int().min(1).max(365).default(75),
    /** Ops alert (worker, daily) once the country database is this close to GEOIP_MAX_AGE_DAYS, and again when it is off. */
    GEOIP_WARN_DAYS: z.coerce.number().int().min(1).max(364).default(21),
    /** F12: an unknown card country refuses the order. Unset: true in production, false elsewhere. */
    CARD_GEO_FAIL_CLOSED: z
      .enum(['', 'true', 'false'])
      .default('')
      .transform((v) => (v === '' ? null : v === 'true')),
    /** Card ordering refused here: the OFAC comprehensively sanctioned set plus RU, BY until the program list is known (spec gap). */
    CARD_BLOCKED_COUNTRIES: z
      .string()
      .default('CU,IR,KP,SY,RU,BY')
      .transform((v) =>
        v
          .split(',')
          .map((x) => x.trim().toUpperCase())
          .filter(Boolean),
      ),
    /** Stock-token option closed here (spec: US, UK, CH, SG) on top of the sanctioned set (see risk/geofence.ts). */
    STOCK_CLOSED_COUNTRIES: z
      .string()
      .default('US,GB,CH,SG')
      .transform((v) =>
        v
          .split(',')
          .map((x) => x.trim().toUpperCase())
          .filter(Boolean),
      ),
    /** Mirror of the on-chain per-account day cap for new accounts (micros; plans/03: 250 USDC). */
    RISK_ACCOUNT_DAY_MICROS: micros(250_000_000n),
    /** Mirror of the on-chain global day cap (micros; plans/03: 5,000 USDC). */
    RISK_GLOBAL_DAY_MICROS: micros(5_000_000_000n),
    /** An account younger than this has the per-account mirror cap (spec 10: 7 days). */
    RISK_NEW_ACCOUNT_DAYS: z.coerce.number().int().min(1).max(365).default(7),
    TELEGRAM_BOT_TOKEN: z.string().default(''),
    TELEGRAM_OPS_CHAT_ID: z.string().default(''),
    /** status.public chain-read cache (seconds). */
    STATUS_CACHE_SEC: z.coerce.number().int().min(1).max(300).default(15),
    // todo 17: pay a user, statements, fund routes
    /** USDC on HyperEVM 999 (todo 17 interface; Relay quote check, chain-facts F33). */
    HYPEREVM_USDC_ADDRESS: address.default('0xb88339CB7199b77E23DB6E890353E22632Ba630f'),
    /** Relay contracts a HyperEVM -> Elysium USDC quote may call on 999 (chain-facts F33), lowercase, comma list. */
    RELAY_IN_ALLOWED_TARGETS: z
      .string()
      .default('0x4cd00e387622c35bddb9b4c962c136462338bc31')
      .transform((v) =>
        v
          .split(',')
          .map((x) => x.trim().toLowerCase())
          .filter(Boolean),
      ),
    /** Bridge page the site links for the HyperEVM USDC route (the user signs on 999 in their own wallet). */
    FUND_RELAY_URL: z.string().default('https://relay.link/bridge/elysium?fromChainId=999'),
    /** First block the statement transfer indexer reads (0 = DEPLOY_BLOCK). */
    TRANSFERS_START_BLOCK: z.coerce.number().int().min(0).default(0),
  })
  .superRefine((env, ctx) => {
    // SR-M1: the sponsor caps nest (op <= account day <= global day <= total) and an op cap of 0 is refused
    if (env.SPONSOR_MAX_OP_USD_MICROS <= 0n)
      ctx.addIssue({ code: 'custom', path: ['SPONSOR_MAX_OP_USD_MICROS'], message: 'must be above 0' });
    if (env.SPONSOR_MAX_OP_USD_MICROS > env.SPONSOR_PER_ACCOUNT_DAILY_USD_MICROS)
      ctx.addIssue({
        code: 'custom',
        path: ['SPONSOR_MAX_OP_USD_MICROS'],
        message: 'above the per-account day cap',
      });
    if (env.SPONSOR_PER_ACCOUNT_DAILY_USD_MICROS > env.SPONSOR_DAILY_BUDGET_USD_MICROS)
      ctx.addIssue({
        code: 'custom',
        path: ['SPONSOR_PER_ACCOUNT_DAILY_USD_MICROS'],
        message: 'above the daily budget',
      });
    if (env.SPONSOR_DAILY_BUDGET_USD_MICROS > env.SPONSOR_TOTAL_BUDGET_USD_MICROS)
      ctx.addIssue({
        code: 'custom',
        path: ['SPONSOR_DAILY_BUDGET_USD_MICROS'],
        message: 'above the total budget',
      });
    // F3: the fill start window holds the whole pay window
    if (env.FILL_MIN_REMAINING_SEC < env.FILL_MIN_PAY_REMAINING_SEC)
      ctx.addIssue({
        code: 'custom',
        path: ['FILL_MIN_REMAINING_SEC'],
        message: 'below FILL_MIN_PAY_REMAINING_SEC',
      });
    if (env.NODE_ENV !== 'production') return;
    if (env.BUNDLER_MODE === 'alto')
      ctx.addIssue({ code: 'custom', path: ['BUNDLER_MODE'], message: 'alto is test only' });
    if (!env.PIMLICO_BASE_URL.startsWith('https://'))
      ctx.addIssue({ code: 'custom', path: ['PIMLICO_BASE_URL'], message: 'https only' });
    if (env.HL_API_URL !== '' && !env.HL_API_URL.startsWith('https://'))
      ctx.addIssue({ code: 'custom', path: ['HL_API_URL'], message: 'https only' });
    if (env.HYPEREVM_CHAIN_ID === 31338)
      ctx.addIssue({
        code: 'custom',
        path: ['HYPEREVM_CHAIN_ID'],
        message: 'the HyperEVM fork is not for production',
      });
    if (env.PIMLICO_API_KEY === '')
      ctx.addIssue({ code: 'custom', path: ['PIMLICO_API_KEY'], message: 'required' });
    if (env.CORS_ORIGINS.some((o) => !o.startsWith('https://')))
      ctx.addIssue({ code: 'custom', path: ['CORS_ORIGINS'], message: 'https origins only' });
    if (!env.COOKIE_SECURE)
      ctx.addIssue({ code: 'custom', path: ['COOKIE_SECURE'], message: 'must be true' });
    if (
      env.IZIPAY_MODE === 'live' &&
      env.IZIPAY_BASE_URL !== '' &&
      !env.IZIPAY_BASE_URL.startsWith('https://')
    )
      ctx.addIssue({ code: 'custom', path: ['IZIPAY_BASE_URL'], message: 'https only' });
    // F4 + F26 (move2 review): a sandbox key pays from fake balance while real escrow orders fill; never in production
    if (env.IZIPAY_API_KEY.startsWith('izpk_test_'))
      ctx.addIssue({ code: 'custom', path: ['IZIPAY_API_KEY'], message: 'sandbox key in production' });
    // F15 + F28 (move2 review), issue fee design 5: live mode needs an active cardholder email; the settlement key only
    // pays escrow (auto-reload) invoices, so it is required only with auto-reload on
    if (env.IZIPAY_MODE === 'live') {
      if (!activeCardholderEmails(env).length)
        ctx.addIssue({
          code: 'custom',
          path: ['IZIPAY_CARDHOLDER_EMAILS'],
          message: 'required in live mode',
        });
      if (env.AUTORELOAD_ENABLED && env.SETTLEMENT_PRIVATE_KEY === '')
        ctx.addIssue({
          code: 'custom',
          path: ['SETTLEMENT_PRIVATE_KEY'],
          message: 'required in live mode with AUTORELOAD_ENABLED=true',
        });
    }
    if (env.ROLE === 'api' && env.WEBAUTHN_VALIDATOR_ADDRESS === '') {
      ctx.addIssue({ code: 'custom', path: ['WEBAUTHN_VALIDATOR_ADDRESS'], message: 'required' });
    }
    // Todo 12: auto-reload needs its key-encryption key and the policy's paymaster in production.
    if (env.AUTORELOAD_ENABLED && env.AUTORELOAD_POLICY_ADDRESS !== '') {
      if (env.AUTORELOAD_KEY_ENC_KEY === '')
        ctx.addIssue({ code: 'custom', path: ['AUTORELOAD_KEY_ENC_KEY'], message: 'required' });
      if (env.AUTORELOAD_PAYMASTER_ADDRESS === '')
        ctx.addIssue({ code: 'custom', path: ['AUTORELOAD_PAYMASTER_ADDRESS'], message: 'required' });
    }
  });

export type Env = z.infer<typeof envSchema>;

/** The email pool: the list, or the old single email as a list of one. */
export function cardholderEmails(
  env: Pick<Env, 'IZIPAY_CARDHOLDER_EMAILS' | 'IZIPAY_CARDHOLDER_EMAIL'>,
): CardholderEmail[] {
  if (env.IZIPAY_CARDHOLDER_EMAILS.length) return env.IZIPAY_CARDHOLDER_EMAILS;
  const one = env.IZIPAY_CARDHOLDER_EMAIL.trim();
  return one ? [{ slot: 1, email: one, active: true }] : [];
}
function activeCardholderEmails(env: Pick<Env, 'IZIPAY_CARDHOLDER_EMAILS' | 'IZIPAY_CARDHOLDER_EMAIL'>) {
  return cardholderEmails(env).filter((e) => e.active);
}

const SECRET_KEYS = [
  'KEEPER_PRIVATE_KEY',
  'PIMLICO_API_KEY',
  'IZIPAY_API_KEY',
  'IZIPAY_API_SECRET',
  'IZIPAY_WEBHOOK_SECRET',
  'FILLER_PRIVATE_KEY',
  'SETTLEMENT_PRIVATE_KEY',
  'AUTORELOAD_KEY_ENC_KEY',
  // todo 14
  'RUNNER_PRIVATE_KEY',
  'PUBLISHER_PRIVATE_KEY',
  'SWAP_EXECUTOR_PRIVATE_KEY',
  // todo 15
  'HL_REWARDS_KEYSTORE_PASSWORD',
  'RESERVE_BRIDGE_PRIVATE_KEY',
  // todo 16
  'TELEGRAM_BOT_TOKEN',
] as const;

type SecretKey = (typeof SECRET_KEYS)[number];
export type Secrets = Readonly<Pick<Env, SecretKey>>;
export type Config = Readonly<Omit<Env, SecretKey>>;

export class ConfigError extends Error {
  constructor(public readonly variables: string[]) {
    super(`Invalid backend configuration: ${variables.join(', ')}`);
  }
}

/** Drops a secret from process.env once its value has been captured (child processes and dumps then lack it). */
export function scrubSecretFromEnv(key: SecretKey): void {
  delete process.env[key];
}

/** Parses env and splits secrets from config. Throws ConfigError carrying variable names only. */
export function loadConfig(env: Record<string, string | undefined>): { config: Config; secrets: Secrets } {
  const result = envSchema.safeParse(env);
  if (!result.success) {
    throw new ConfigError([...new Set(result.error.issues.map((i) => String(i.path[0] ?? 'environment')))]);
  }
  const parsed = result.data;
  // todo 15: HL_ROUTE_ENABLED (runbook 15) turns the route on for the menu, the engine and the delivery job.
  if (parsed.HL_ROUTE_ENABLED) parsed.HYPERCORE_ROUTE_ENABLED = true;
  parsed.IZIPAY_CARDHOLDER_EMAILS = cardholderEmails(parsed);
  const secrets = {} as Record<string, unknown>;
  const rest: Record<string, unknown> = { ...parsed };
  for (const key of SECRET_KEYS) {
    secrets[key] = parsed[key];
    delete rest[key];
  }
  return { config: Object.freeze(rest) as Config, secrets: Object.freeze(secrets) as Secrets };
}

function loadOrExit() {
  try {
    return loadConfig(process.env);
  } catch (error) {
    if (error instanceof ConfigError) {
      process.stderr.write(`${error.message}\n`);
      process.exit(1);
    }
    throw error;
  }
}

const loaded = loadOrExit();
export const config: Config = loaded.config;
export const secrets: Secrets = loaded.secrets;
