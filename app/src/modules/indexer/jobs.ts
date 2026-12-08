import { erc20Abi, getAddress } from 'viem';
import { config } from '../../config';
import type { JobModule } from '../../lib/modules';
import { publicClient } from '../../lib/viem';
import { defaultDeps, POLL_MS, runLoop } from './indexer';

/** USDC must have 6 decimals and kHYPE 18 (schema amount convention); read on chain at boot. */
export async function checkDecimals(
  read: (token: `0x${string}`) => Promise<number> = (token) =>
    publicClient.readContract({ address: token, abi: erc20Abi, functionName: 'decimals' }),
): Promise<void> {
  const [usdc, khype] = await Promise.all([
    read(getAddress(config.USDC_ADDRESS)),
    read(getAddress(config.KHYPE_ADDRESS)),
  ]);
  if (usdc !== 6 || khype !== 18)
    throw new Error(
      `token decimals differ from the schema convention: USDC ${usdc} (want 6), kHYPE ${khype} (want 18)`,
    );
}

const controller = new AbortController();
export const stopIndexer = () => controller.abort();

/** The indexer is a long-running poll loop (250 ms), not a queue job; the worker starts it once. */
const indexerJobs: JobModule = async (ctx) => {
  await checkDecimals();
  const deps = defaultDeps();
  if (deps.addresses.length === 0) {
    ctx.logger.warn('indexer: no contract addresses set; idle');
    return;
  }
  ctx.logger.info({ contracts: Object.keys(deps.contracts), pollMs: POLL_MS }, 'indexer: starting');
  void runLoop(deps, controller.signal).catch((err) =>
    ctx.logger.error({ err: String(err) }, 'indexer: loop stopped'),
  );
};

export default indexerJobs;
