import { env, pipelineLogEnabled } from './config/env';
import { Worker } from 'bullmq';
import { logger } from './config/logger';
import { pipelineLogger } from './config/pipelineLogger';
import { describeModels, istStamp } from './modules/generation/pipelineLog';
import { getSettings } from './modules/generation/settings';
import { keepAwake, withKeepAwake } from './shared/keepAwake';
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
    const worker = new Worker(def.queue, def.keepAwake ? withKeepAwake(def.processor) : def.processor, {
      connection: bullConnectionOptions,
      prefix: BULL_PREFIX,
      concurrency: def.concurrency,
      limiter: def.limiter,
      ...(def.lockDuration ? { lockDuration: def.lockDuration } : {}),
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
  // Always (also in combined.log): which AI provider this process uses. env is read once at
  // start, so after editing .env the worker must be restarted (worker:dev does it automatically).
  const models = describeModels(env.AI_PROVIDER);
  logger.info(
    `[worker] AI provider=${env.AI_PROVIDER} (${models.where}) gen=${models.gen} verify=${models.verify} embed=${models.embed}`,
  );
  await printStartupBanner();
};

/** Boxed startup banner in the pipeline trace (GEN_PIPELINE_LOG only). Never fails the start. */
const printStartupBanner = async () => {
  if (!pipelineLogEnabled) return;
  const m = describeModels(env.AI_PROVIDER);
  let budget = `$${env.AI_DAILY_BUDGET_USD}/day (env)`;
  try {
    const s = await getSettings();
    budget = `$${s.aiDailyBudgetUsd}/day`;
  } catch {
    /* settings table not reachable: show the env value */
  }
  const line = '═'.repeat(78);
  pipelineLogger.info(
    [
      '',
      line,
      ` PREPJINI WORKER STARTED  ·  ${istStamp()}  ·  NODE_ENV=${env.NODE_ENV}  pid=${process.pid}`,
      ` AI provider : ${env.AI_PROVIDER}${env.AI_PROVIDER === 'fake' ? '   ⚠ fixtures only, NOT real AI' : ''}`,
      ` endpoint    : ${m.where}`,
      ` models      : gen=${m.gen}  verify=${m.verify}  embed=${m.embed}`,
      ` daily budget: ${budget}   inline verify: ${env.AI_VERIFY_INLINE}`,
      ` queues      : ${processors.map((p) => `${p.queue} x${p.concurrency}`).join(', ')}`,
      ` keep awake  : ${keepAwake.enabled ? 'on (no idle sleep while AI jobs run; lid close still sleeps)' : 'off'}`,
      ` job locks   : ${processors.map((p) => `${p.queue} ${Math.round((p.lockDuration ?? 30_000) / 1000)}s`).join(', ')}`,
      ` trace       : console + logs/pipeline.log (GEN_PIPELINE_LOG)`,
      line,
      '',
    ].join('\n'),
  );
};

let shuttingDown = false;
const shutdown = async (signal: string) => {
  if (shuttingDown) return;
  shuttingDown = true;
  logger.info(`[worker] ${signal} received, finishing active jobs`);
  const force = setTimeout(() => process.exit(1), 30_000).unref();
  await Promise.allSettled(workers.map((w) => w.close())); // waits for in-flight jobs
  keepAwake.shutdown();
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
