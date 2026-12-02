import { AiError } from './errors';

/**
 * Retry policy for one logical AI call (spec §6.2, US-2.2). Used by BaseGenerator (base.ts) around
 * every generate / verify / embed call, so all providers retry in exactly the same way.
 *
 * - transient errors: up to `transientRetries` retries (default 3) with exponential backoff + jitter
 * - schema errors:    up to `schemaAttempts` attempts in total (default 3)
 * - blocked / fatal:  thrown at once
 *
 * `attempt` is called once per try; the provider reports each try to the ledger itself
 * (see BaseGenerator.attempt), so this file knows nothing about cost or metering.
 */
export interface RetryOptions {
  /** How many times a transient error may be retried (default 3 → at most 4 tries for transient errors). */
  transientRetries?: number;
  /** Total tries allowed when the response has a bad shape (default 3 → at most 2 schema retries). */
  schemaAttempts?: number;
  /** Starting backoff ceiling in milliseconds (default 1000). Doubles on each transient retry. */
  baseDelayMs?: number;
  /** Upper limit for any single backoff wait, in milliseconds (default 20 000). */
  maxDelayMs?: number;
  /** Injected in tests so retries do not really wait. Default: a real setTimeout. */
  sleep?: (ms: number) => Promise<void>;
  /** Injected in tests to make the jitter predictable. Must return a number in [0, 1). Default: Math.random. */
  random?: () => number;
}

/** Real wait used outside tests: resolves after `ms` milliseconds. */
const defaultSleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/**
 * Exponential backoff with full jitter: random(0, min(max, base·2^n)).
 *
 * - `retry` is the 0-based number of the transient retry (0 for the first retry).
 * - The ceiling grows 1×, 2×, 4×, ... of `base` but never goes above `max`.
 * - "Full jitter" means we wait a random time between 0 and that ceiling (not ceiling ± a bit).
 *   When many workers hit a 429 at the same moment, this spreads their retries out so they do
 *   not all hit the provider again at the same instant.
 *
 * Returns the wait in whole milliseconds.
 */
export const backoffDelay = (retry: number, base: number, max: number, random: () => number) =>
  Math.round(random() * Math.min(max, base * 2 ** retry));

/**
 * Run `attempt` until it succeeds or the retry policy says stop.
 *
 * @param attempt Does one try. Receives `n`, the 0-based try number (0 = first try).
 * @param opts    Optional limits/test hooks (see RetryOptions).
 * @returns       The first successful result of `attempt`.
 * @throws        The last AiError when the error is blocked/fatal or the matching budget is used up.
 */
export async function withRetry<T>(attempt: (n: number) => Promise<T>, opts: RetryOptions = {}): Promise<T> {
  const transientRetries = opts.transientRetries ?? 3;
  const schemaAttempts = opts.schemaAttempts ?? 3;
  const base = opts.baseDelayMs ?? 1000;
  const max = opts.maxDelayMs ?? 20_000;
  const sleep = opts.sleep ?? defaultSleep;
  const random = opts.random ?? Math.random;

  // Two separate budgets: a call that hits one 429 and then one bad JSON uses one of each.
  let transientUsed = 0; // transient retries already done
  let schemaUsed = 0; // schema failures seen so far
  for (let n = 0; ; n++) {
    try {
      return await attempt(n);
    } catch (err) {
      // 1. Normalise: anything that is not an AiError (e.g. an unexpected network/runtime error)
      //    is treated as transient, so it gets the backoff-and-retry treatment.
      const e = err instanceof AiError ? err : new AiError('transient', (err as Error).message);
      // 2. Transient (429 / 5xx / timeout): wait with backoff + full jitter, then try again,
      //    as long as fewer than `transientRetries` retries have been used.
      if (e.kind === 'transient' && transientUsed < transientRetries) {
        await sleep(backoffDelay(transientUsed, base, max, random));
        transientUsed++;
        continue;
      }
      // 3. Schema (bad JSON / wrong shape): count this failed try first, then retry at once
      //    (no wait; the provider is fine, the answer was just malformed) while the total number
      //    of schema tries is still below `schemaAttempts`. With the default 3: fail, fail → retry,
      //    third failure → throw.
      if (e.kind === 'schema' && ++schemaUsed < schemaAttempts) continue;
      // 4. Blocked, fatal, or a budget is used up: give up and pass the error to the caller.
      throw e;
    }
  }
}
