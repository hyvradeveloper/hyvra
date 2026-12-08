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
const micros = (defaultValue: bigint) => z.coerce.bigint().nonnegative().default(defaultValue);
/** A chain id from a fixed allow list (anything else, such as another project's chain, is refused at boot). */
const chainId = (defaultId: number, allowed: readonly number[]) =>
  z.coerce
    .number()
    .int()
    .refine((id) => allowed.includes(id), { message: `chain id must be one of ${allowed.join(', ')}` })
    .default(defaultId);

export const ALLOWED_CHAIN_IDS = [99901, 99801, 31337] as const;
export const ALLOWED_HYPEREVM_CHAIN_IDS = [999, 998, 31337] as const;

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

    /** Believe cf-connecting-ip and x-forwarded-for from loopback or private peers. false: socket address only. */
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
    SPONSOR_TOTAL_BUDGET_USD_MICROS: micros(50_000_000n),
    SPONSOR_DAILY_BUDGET_USD_MICROS: micros(25_000_000n),
    SPONSOR_PER_ACCOUNT_DAILY_OPS: z.coerce.number().int().nonnegative().default(20),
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
  })
  .superRefine((env, ctx) => {
    if (env.NODE_ENV !== 'production') return;
    if (env.BUNDLER_MODE === 'alto')
      ctx.addIssue({ code: 'custom', path: ['BUNDLER_MODE'], message: 'alto is test only' });
    if (env.PIMLICO_API_KEY === '')
      ctx.addIssue({ code: 'custom', path: ['PIMLICO_API_KEY'], message: 'required' });
    if (env.CORS_ORIGINS.some((o) => !o.startsWith('https://')))
      ctx.addIssue({ code: 'custom', path: ['CORS_ORIGINS'], message: 'https origins only' });
    if (!env.COOKIE_SECURE)
      ctx.addIssue({ code: 'custom', path: ['COOKIE_SECURE'], message: 'must be true' });
    if (env.ROLE === 'api' && env.WEBAUTHN_VALIDATOR_ADDRESS === '') {
      ctx.addIssue({ code: 'custom', path: ['WEBAUTHN_VALIDATOR_ADDRESS'], message: 'required' });
    }
  });

export type Env = z.infer<typeof envSchema>;

const SECRET_KEYS = ['KEEPER_PRIVATE_KEY', 'PIMLICO_API_KEY'] as const;

type SecretKey = (typeof SECRET_KEYS)[number];
export type Secrets = Readonly<Pick<Env, SecretKey>>;
export type Config = Readonly<Omit<Env, SecretKey>>;

export class ConfigError extends Error {
  constructor(public readonly variables: string[]) {
    super(`Invalid backend configuration: ${variables.join(', ')}`);
  }
}

/** Parses env and splits secrets from config. Throws ConfigError carrying variable names only. */
export function loadConfig(env: Record<string, string | undefined>): { config: Config; secrets: Secrets } {
  const result = envSchema.safeParse(env);
  if (!result.success) {
    throw new ConfigError([...new Set(result.error.issues.map((i) => String(i.path[0] ?? 'environment')))]);
  }
  const parsed = result.data;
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
