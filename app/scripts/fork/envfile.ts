/**
 * Todo 20a: writes backend/.fork/backend.env.fork (the API and worker env on the fork) and .fork/alto.json (the
 * bundler's config, so no key is on a command line). Both mode 600, gitignored, rewritten only when missing
 * ("skip" otherwise; reset.sh removes them). Hot-role keys are anvil's public test keys in the roles-31337.env
 * order (fork only); izipay secrets and the session-key encryption key are random per fork. Prints only the
 * addresses up.sh must fund, never a key.
 *   bun run scripts/fork/envfile.ts
 */
import { randomBytes } from 'node:crypto';
import { existsSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Hex } from 'viem';
import { generatePrivateKey, privateKeyToAddress } from 'viem/accounts';
import { anvilAccounts, env, FACTS, FORK_DIR, markStep, readRecord, stepDone } from './lib';

const ENV = join(FORK_DIR, 'backend.env.fork');
const ALTO = join(FORK_DIR, 'alto.json');
const acct = anvilAccounts();
const key = (i: number) => (acct[i] as { key: Hex }).key;
const addr = (i: number) => (acct[i] as { address: string }).address;

// Extra fork-only keys (not anvil's): the generic keeper and Alto's utility wallet. Kept so reruns reuse them.
let extra = stepDone('extra-keys');
if (!extra) {
  extra = JSON.stringify({ keeper: generatePrivateKey(), altoUtility: generatePrivateKey() });
  markStep('extra-keys', extra);
}
const ek = JSON.parse(extra) as { keeper: Hex; altoUtility: Hex };

if (existsSync(ENV) && existsSync(ALTO)) console.log('skip: backend.env.fork and alto.json exist');
else {
  const r = readRecord();
  const a = r.phase1.addresses;
  const ely = `http://127.0.0.1:${env('ELY_FORK')}`;
  const hex32 = () => randomBytes(32).toString('hex');
  const lines: Record<string, string | number> = {
    HYVRA_ENV: 'fork',
    NODE_ENV: 'development',
    LOG_LEVEL: 'info',
    PORT: env('API'),
    DATABASE_URL: `postgres://localhost/${env('FORK_DB')}`,
    REDIS_URL: `redis://127.0.0.1:6379/${env('FORK_REDIS_DB')}`,
    CORS_ORIGINS: `http://localhost:${env('WEB')},http://127.0.0.1:${env('WEB')}`,
    CHAIN_ID: 31337,
    ELYSIUM_CHAIN_ID: 31337,
    // the HyperEVM fork up.sh starts (31338, allowed outside production since BACKLOG 54-62)
    HYPEREVM_CHAIN_ID: 31338,
    RPC_URLS: ely,
    PUBLIC_RPC_URL: ely,
    KEEPER_PRIVATE_KEY: ek.keeper,
    WEBAUTHN_VALIDATOR_ADDRESS: FACTS.webauthnValidator,
    WEBAUTHN_USE_PRECOMPILE: 'true',
    WEBAUTHN_RP_ID: 'localhost',
    WEBAUTHN_ORIGINS: `http://localhost:${env('WEB')}`,
    // todo 21 tried BUNDLER_MODE=pimlico (PIMLICO_BASE_URL = the sponsor proxy): the auto-reload keeper stopped topping
    // up (docs/handoffs/21.md finding 3), so the fork stays on alto, where number claim, HyperCore link and pay come back
    // unsponsored for a fresh 0-HYPE account.
    BUNDLER_MODE: 'alto',
    // the sponsor proxy forwards every bundler method to Alto (and answers pm_sponsorUserOperation)
    ALTO_URL: `http://127.0.0.1:${env('SPONSOR')}`,
    ADMIN_ADDRESSES: addr(8),
    SIWE_ALLOWED_DOMAINS: `localhost:${env('WEB')}`,
    RELOAD_ESCROW_ADDRESS: a.reloadEscrow ?? '',
    REWARD_DISTRIBUTOR_ADDRESS: a.rewardDistributor ?? '',
    REWARD_VAULT_ADDRESS: a.rewardVault ?? '',
    FEE_SPLITTER_ADDRESS: a.feeSplitter ?? '',
    HYPER_REGISTRY_ADDRESS: a.hyperAddressRegistry ?? '',
    NUMBER_REGISTRY_ADDRESS: a.numberRegistry ?? '',
    AUTORELOAD_POLICY_ADDRESS: a.autoReloadPolicy ?? '',
    DEPLOY_BLOCK: r.deployBlock,
    // mock: the launch mode until the supplier facts land (BACKLOG 7, runbooks/11); live mode reaches the izipay mock
    // over http (BACKLOG 55) but every fill refunds by design (reload/float.ts FLOAT_PAYER_NOT_CONFIGURED)
    IZIPAY_MODE: 'mock',
    IZIPAY_LIVE_WRITES: 'true',
    IZIPAY_BASE_URL: `http://127.0.0.1:${env('IZIPAY_MOCK')}/api/v1`,
    IZIPAY_ACCOUNT_REF: 'fork',
    IZIPAY_API_KEY: hex32(),
    IZIPAY_API_SECRET: hex32(),
    IZIPAY_WEBHOOK_SECRET: hex32(),
    FILLER_PRIVATE_KEY: key(1),
    RUNNER_PRIVATE_KEY: key(2),
    SWAP_EXECUTOR_PRIVATE_KEY: key(3),
    RESERVE_BRIDGE_PRIVATE_KEY: key(4),
    AUTORELOAD_KEY_ENC_KEY: `0x${hex32()}`,
    AUTORELOAD_PAYMASTER_ADDRESS: r.forkVerifyingPaymaster ?? '',
    LAUNCH_EPOCH_START: new Date().toISOString(),
    RELAY_API_URL: `http://127.0.0.1:${env('RELAY_MOCK')}`,
    // izipay mock: where it posts signed webhooks (the API's route)
    WEBHOOK_URL: `http://127.0.0.1:${env('API')}/v1/webhooks/izipay`,
  };
  writeFileSync(
    ENV,
    `${Object.entries(lines)
      .map(([k, v]) => `${k}=${v}`)
      .join('\n')}\n`,
    { mode: 0o600 },
  );
  const alto = {
    'rpc-url': ely,
    entrypoints: FACTS.entryPoint,
    'executor-private-keys': key(9),
    'utility-private-key': ek.altoUtility,
    'safe-mode': false,
    port: Number(env('BUNDLER')),
    'log-level': 'warn',
  };
  writeFileSync(ALTO, JSON.stringify(alto), { mode: 0o600 });
  console.log(`wrote ${ENV} and ${ALTO}`);
}
// role addresses 1..4, the executor (9), the keeper and Alto's utility wallet need HYPE (and USDC for 1..4)
console.log(
  `FUND ${[1, 2, 3, 4, 9].map(addr).join(' ')} ${privateKeyToAddress(ek.keeper)} ${privateKeyToAddress(ek.altoUtility)}`,
);
