import { buildApp, serveOptions } from '../app';
import { config } from '../config';
import { sql } from '../db/client';
import { logger } from '../lib/logger';
import { routeModules } from '../lib/modules';
import { closeQueues } from '../lib/queue';
import { closeRedis } from '../lib/redis';

const app = buildApp(routeModules);
const server = Bun.serve(serveOptions(app, config.PORT));
logger.info({ port: server.port, chainId: config.CHAIN_ID }, 'api listening');

let shuttingDown = false;
async function shutdown(): Promise<void> {
  if (shuttingDown) return;
  shuttingDown = true;
  const force = setTimeout(() => {
    logger.error('shutdown deadline exceeded');
    process.exit(1);
  }, 15_000);
  try {
    await server.stop();
    await Promise.allSettled([sql.end(), closeRedis(), closeQueues()]);
  } finally {
    clearTimeout(force);
  }
  process.exit(0);
}

process.once('SIGTERM', () => void shutdown());
process.once('SIGINT', () => void shutdown());
process.on('unhandledRejection', (reason) => {
  logger.error({ err: reason }, 'unhandled rejection');
});
