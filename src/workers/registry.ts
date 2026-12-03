import type { Processor, WorkerOptions } from 'bullmq';
import type { QueueName } from '../config/queue.config';
import { emailProcessor } from './email.processor';
import { GENERATION_LOCK_MS, generationProcessor } from '../modules/generation/processors/generate';
import { verificationProcessor } from '../modules/generation/processors/verify';

/** One BullMQ worker: which queue it reads, the function that handles a job, and its limits. */
export interface ProcessorDef {
  queue: QueueName;
  processor: Processor;
  concurrency: number;
  limiter?: WorkerOptions['limiter'];
  /**
   * How long BullMQ's job lock lasts without renewal (default 30s). Long AI jobs use minutes,
   * so a short laptop sleep / process freeze does not mark the job stalled and run it twice.
   */
  lockDuration?: number;
  /** Keep a Windows dev laptop awake while a job of this queue runs (src/shared/keepAwake.ts). */
  keepAwake?: boolean;
}

/**
 * Every background processor the worker runs.
 * To add one (e.g. the AI developer's generation processor): write the processor file,
 * add its queue name to QUEUE_NAMES in config/queue.config.ts, and add ONE line below.
 */
export const processors: ProcessorDef[] = [
  { queue: 'email', processor: emailProcessor, concurrency: 2, limiter: { max: 5, duration: 1000 } },
  // AI generation jobs (processors/generate.ts): up to 2 jobs at once per worker process; each
  // job is long (many batches) and already runs 5 verifications in parallel inside.
  {
    queue: 'generation',
    processor: generationProcessor,
    concurrency: 2,
    lockDuration: GENERATION_LOCK_MS,
    keepAwake: true,
  },
  // Embed + verify one teacher-authored / imported question (processors/verify.ts).
  {
    queue: 'verification',
    processor: verificationProcessor,
    concurrency: 3,
    lockDuration: 5 * 60_000,
    keepAwake: true,
  },
];
