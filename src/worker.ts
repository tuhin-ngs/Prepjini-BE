import './config/env';
import { Worker } from 'bullmq';
import { logger } from './config/logger';
import { bullConnectionOptions, closeRedis, connectRedis } from './config/redis';
import { BULL_PREFIX, closeQueues } from './config/queue.config';
import { closeDb, initDb } from './db';
import { processors } from './workers/registry';

/**
 * Worker process: runs BullMQ processors (email now; AI generation/verification from S2,
 * autosave flush and analytics later). Separate from the API so long AI jobs never slow down
 * API requests and API deploys don't kill jobs halfway (spec §4.1).
 *
 * It connects to the DB but never syncs the schema (only the API does).
 */
const workers: Worker[] = [];

const start = async () => {
  await connectRedis();
  await initDb({ sync: false });

  for (const def of processors) {
    const worker = new Worker(def.queue, def.processor, {
      connection: bullConnectionOptions,
      prefix: BULL_PREFIX,
      concurrency: def.concurrency,
      limiter: def.limiter,
    });
    worker.on('completed', (job) =>
      logger.info(`[worker:${def.queue}] job ${job.id} (${job.name}) completed`),
    );
    worker.on('failed', (job, err) =>
      logger.error(
        `[worker:${def.queue}] job ${job?.id} (${job?.name}) failed (attempt ${job?.attemptsMade})`,
        {
          error: err.message,
        },
      ),
    );
    worker.on('error', (err) => logger.error(`[worker:${def.queue}] error`, { error: err.message }));
    workers.push(worker);
  }
  logger.info(`[worker] started: ${processors.map((p) => `${p.queue}(x${p.concurrency})`).join(', ')}`);
};

let shuttingDown = false;
const shutdown = async (signal: string) => {
  if (shuttingDown) return;
  shuttingDown = true;
  logger.info(`[worker] ${signal} received, finishing active jobs`);
  const force = setTimeout(() => process.exit(1), 30_000).unref();
  await Promise.allSettled(workers.map((w) => w.close())); // waits for in-flight jobs
  await closeQueues();
  await closeRedis();
  await closeDb();
  clearTimeout(force);
  process.exit(0);
};

process.on('SIGINT', () => void shutdown('SIGINT'));
process.on('SIGTERM', () => void shutdown('SIGTERM'));

start().catch((err: Error) => {
  logger.error(`[worker] failed to start: ${err.message}`, { stack: err.stack });
  process.exit(1);
});
