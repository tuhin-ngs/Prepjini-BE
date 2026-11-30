import './config/env'; // validate env first; exits with a clear message if anything is missing
import type { Server } from 'http';
import { env } from './config/env';
import { logger } from './config/logger';
import { closeRedis, connectRedis } from './config/redis';
import { closeQueues } from './config/queue.config';
import { closeDb, initDb } from './db';
import { API_PREFIX, createApp } from './app';

/**
 * API process. Background jobs run in a separate process: `npm run worker` (src/worker.ts).
 */
let server: Server | undefined;

const start = async () => {
  await connectRedis();
  logger.info('[redis] connected', { host: env.REDIS_HOST, port: env.REDIS_PORT });
  await initDb({ sync: true });

  const app = createApp();
  server = app.listen(env.PORT, () => {
    logger.info(`[api] listening on http://localhost:${env.PORT}${API_PREFIX}`);
    if (env.API_DOCS_ENABLED && env.NODE_ENV !== 'production') {
      logger.info(`[api] docs at http://localhost:${env.PORT}${API_PREFIX}/docs`);
    }
  });
};

let shuttingDown = false;
const shutdown = async (signal: string) => {
  if (shuttingDown) return;
  shuttingDown = true;
  logger.info(`[api] ${signal} received, shutting down`);
  const force = setTimeout(() => process.exit(1), 10_000).unref();
  await new Promise<void>((resolve) => (server ? server.close(() => resolve()) : resolve()));
  await closeQueues();
  await closeRedis();
  await closeDb();
  clearTimeout(force);
  process.exit(0);
};

process.on('SIGINT', () => void shutdown('SIGINT'));
process.on('SIGTERM', () => void shutdown('SIGTERM'));
process.on('unhandledRejection', (reason) => logger.error('[api] unhandledRejection', { reason }));

start().catch((err: Error) => {
  logger.error(`[api] failed to start: ${err.message}`, { stack: err.stack });
  process.exit(1);
});
