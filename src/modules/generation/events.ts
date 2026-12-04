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

/**
 * Live "the AI is writing" tick while one batch is being written (streaming providers only, e.g.
 * Ollama, about every 10 s). Not saved anywhere: it only lets the page show activity between
 * batches. The next `progress` snapshot (after the batch) replaces it. Sent as SSE `writing`.
 */
export interface JobWritingTick {
  /** Batch number in this run (1, 2, ...). */
  batch: number;
  /** Questions asked for in this batch. */
  want: number;
  /** Reply tokens written so far. */
  tokens: number;
  /** Time since the batch's request was sent, in ms. */
  elapsedMs: number;
}

/** Channel for the live writing ticks of one job, e.g. "genjob:0193…:live". */
export const liveChannel = (jobId: string) => `${jobChannel(jobId)}:live`;

/** Publish one writing tick. Never throws (same best-effort rule as publishProgress). */
export const publishWriting = async (jobId: string, tick: JobWritingTick) => {
  try {
    await redis.publish(liveChannel(jobId), JSON.stringify(tick));
  } catch (err) {
    logger.warn('[generation] writing tick publish failed', { jobId, error: (err as Error).message });
  }
};
