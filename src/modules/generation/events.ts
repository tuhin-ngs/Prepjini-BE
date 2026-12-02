import { logger } from '../../config/logger';
import { redis } from '../../config/redis';
import type { GenerationJobDto } from './schemas';

/**
 * Job progress over Redis pub/sub (spec §6.5): the worker publishes, the API's SSE endpoint
 * subscribes and forwards to the teacher's browser. Channel: genjob:{jobId}.
 */
export const jobChannel = (jobId: string) => `genjob:${jobId}`;

export const TERMINAL_STATUSES = ['completed', 'partially_completed', 'failed', 'cancelled'] as const;

/** Publish a job snapshot. Never throws: progress is best-effort; GET /jobs/:id is the truth. */
export const publishProgress = async (job: GenerationJobDto) => {
  try {
    await redis.publish(jobChannel(job.id), JSON.stringify(job));
  } catch (err) {
    logger.warn('[generation] progress publish failed', { jobId: job.id, error: (err as Error).message });
  }
};
