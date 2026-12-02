import type { Processor, WorkerOptions } from 'bullmq';
import type { QueueName } from '../config/queue.config';
import { emailProcessor } from './email.processor';

/** One BullMQ worker: which queue it reads, the function that handles a job, and its limits. */
export interface ProcessorDef {
  queue: QueueName;
  processor: Processor;
  concurrency: number;
  limiter?: WorkerOptions['limiter'];
}

/**
 * Every background processor the worker runs.
 * To add one (e.g. the AI developer's generation processor): write the processor file,
 * add its queue name to QUEUE_NAMES in config/queue.config.ts, and add ONE line below.
 */
export const processors: ProcessorDef[] = [
  { queue: 'email', processor: emailProcessor, concurrency: 2, limiter: { max: 5, duration: 1000 } },
];
