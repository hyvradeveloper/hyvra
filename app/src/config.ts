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
/** A chain id from a fixed allow list (anything else, such as another project's chain, is refused at boot). */
const chainId = (defaultId: number, allowed: readonly number[]) =>
  z.coerce
    .number()
    .int()
    .refine((id) => allowed.includes(id), { message: `chain id must be one of ${allowed.join(', ')}` })
    .default(defaultId);

export const ALLOWED_CHAIN_IDS = [99901, 99801, 31337] as const;
export const ALLOWED_HYPEREVM_CHAIN_IDS = [999, 998, 31337] as const;

const envSchema = z.object({
  NODE_ENV: z.enum(['development', 'production', 'test']).default('development'),
  ROLE: z.enum(['api', 'worker', 'migrate']).default('api'),
  PORT: z.coerce.number().int().min(1).max(65535).default(8080),
  LOG_LEVEL: z.enum(['trace', 'debug', 'info', 'warn', 'error', 'fatal', 'silent']).default('info'),
  DATABASE_URL: z.string().min(1).default('postgres://localhost/hyvra_dev'),
  TEST_DATABASE_URL: z.string().default(''),
  REDIS_URL: z.string().min(1).default('redis://127.0.0.1:6379'),
  CORS_ORIGINS: csv,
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
});

export type Env = z.infer<typeof envSchema>;

const SECRET_KEYS = ['KEEPER_PRIVATE_KEY'] as const;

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
