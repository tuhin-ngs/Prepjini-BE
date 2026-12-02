import { logger } from '../../config/logger';
import { redis } from '../../config/redis';
import type { GenerationJobDto } from './schemas';

/**
 * Job progress over Redis pub/sub (spec §6.5, AI-plan §4 S2 items 3.5 and 5).
 *
 * Flow: the generate worker (processors/generate.ts) and cancelJob() in service.ts publish a job
 * snapshot after each change; the API's SSE endpoint (controller.ts) subscribes to the job's
 * channel and forwards each message to the teacher's browser.
 * Channel name: genjob:{jobId}.
 */

/** Redis pub/sub channel name for one job, e.g. "genjob:0193…". Publisher and subscriber both use this. */
export const jobChannel = (jobId: string) => `genjob:${jobId}`;

/**
 * Job statuses after which nothing more will happen to the job. The SSE stream closes when it
 * sees one of these (service.ts `isTerminal`). `paused` is NOT terminal: a paused job resumes.
 */
export const TERMINAL_STATUSES = ['completed', 'partially_completed', 'failed', 'cancelled'] as const;

/**
 * Publish a job snapshot (the same DTO that GET /generation/jobs/:id returns) as JSON.
 * Never throws: progress is best-effort. If a message is lost, the client can still read the
 * true state from GET /jobs/:id, so a Redis error is only logged.
 */
export const publishProgress = async (job: GenerationJobDto) => {
  try {
    await redis.publish(jobChannel(job.id), JSON.stringify(job));
  } catch (err) {
    logger.warn('[generation] progress publish failed', { jobId: job.id, error: (err as Error).message });
  }
};
