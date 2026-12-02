import { Queue, type JobsOptions } from 'bullmq';
import { bullConnectionOptions } from './redis';
import { env } from './env';

/**
 * Queue names. Processors are registered in src/workers/registry.ts.
 * generation = AI generation jobs (spec §6.5); verification = embed + verify one authored question.
 */
export const QUEUE_NAMES = {
  email: 'email',
  // one BullMQ job per generation_jobs row; BullMQ job id = DB id (see planGeneration)
  generation: 'generation',
  // one BullMQ job per authored/imported question (see enqueueVerification)
  verification: 'verification',
} as const;
export type QueueName = (typeof QUEUE_NAMES)[keyof typeof QUEUE_NAMES];

/** Redis key prefix for all BullMQ data (keeps it apart from cache keys). */
export const BULL_PREFIX = `${env.REDIS_KEY_PREFIX}bull`;

// Same defaults as LearnJini-BE queue.config.ts.
export const defaultJobOptions: JobsOptions = {
  attempts: 3,
  backoff: { type: 'exponential', delay: 5000 },
  removeOnComplete: { age: 24 * 3600 },
  removeOnFail: { age: 7 * 24 * 3600 },
};

// Queues are created lazily so that importing this file never opens a Redis connection.
const queues = new Map<string, Queue>();

/** The Queue for `name` (created once). Enqueue with `getQueue('generation').add(jobName, data, opts)`. */
export const getQueue = (name: QueueName): Queue => {
  let q = queues.get(name);
  if (!q) {
    q = new Queue(name, { connection: bullConnectionOptions, prefix: BULL_PREFIX, defaultJobOptions });
    queues.set(name, q);
  }
  return q;
};

/** Close every queue opened by getQueue (graceful shutdown, tests). */
export const closeQueues = async () => {
  await Promise.allSettled([...queues.values()].map((q) => q.close()));
  queues.clear();
};
