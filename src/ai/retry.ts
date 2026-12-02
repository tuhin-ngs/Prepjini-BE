import { AiError } from './errors';

/**
 * Retry policy for one logical AI call (spec §6.2, US-2.2):
 * - transient errors: up to `transientRetries` retries (default 3) with exponential backoff + jitter
 * - schema errors:    up to `schemaAttempts` attempts in total (default 3)
 * - blocked / fatal:  thrown at once
 * `attempt` is called once per try; the provider reports each try to the ledger itself.
 */
export interface RetryOptions {
  transientRetries?: number;
  schemaAttempts?: number;
  baseDelayMs?: number;
  maxDelayMs?: number;
  /** Injected in tests. */
  sleep?: (ms: number) => Promise<void>;
  random?: () => number;
}

const defaultSleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/** Exponential backoff with full jitter: random(0, min(max, base·2^n)). */
export const backoffDelay = (retry: number, base: number, max: number, random: () => number) =>
  Math.round(random() * Math.min(max, base * 2 ** retry));

export async function withRetry<T>(attempt: (n: number) => Promise<T>, opts: RetryOptions = {}): Promise<T> {
  const transientRetries = opts.transientRetries ?? 3;
  const schemaAttempts = opts.schemaAttempts ?? 3;
  const base = opts.baseDelayMs ?? 1000;
  const max = opts.maxDelayMs ?? 20_000;
  const sleep = opts.sleep ?? defaultSleep;
  const random = opts.random ?? Math.random;

  let transientUsed = 0;
  let schemaUsed = 0;
  for (let n = 0; ; n++) {
    try {
      return await attempt(n);
    } catch (err) {
      const e = err instanceof AiError ? err : new AiError('transient', (err as Error).message);
      if (e.kind === 'transient' && transientUsed < transientRetries) {
        await sleep(backoffDelay(transientUsed, base, max, random));
        transientUsed++;
        continue;
      }
      if (e.kind === 'schema' && ++schemaUsed < schemaAttempts) continue;
      throw e;
    }
  }
}
