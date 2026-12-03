import { costUsdMicros, createGenerator, type AttemptObserver, type CreateGeneratorOptions } from '../../ai';
import * as repo from './repo';

/**
 * Metering (spec §6.1 "every call is metered", spec §5.4 ai_usage_ledger).
 *
 * The AI layer (src/ai) calls an AttemptObserver after every provider attempt (generate, verify or
 * embed; successful or failed; retries included). This file supplies that observer: it writes one
 * ai_usage_ledger row per attempt, priced from MODEL_PRICING, and keeps a running total so a job
 * can add its own cost to generation_jobs.cost_usd_micros.
 *
 * Callers: processors/generate.ts and processors/verify.ts use createMeteredGenerator().
 * The ledger rows are what budget.ts sums to get today's spend.
 */

/** Who an AI call is charged to. Copied onto every ledger row. */
export interface LedgerContext {
  /** Tenant (school) of the person who caused the call; the requester's tenant for jobs. */
  tenantId: string;
  /** User who caused the call; null for system work with no user. */
  userId: string | null;
  /** generation_jobs.id when the call belongs to a job; null otherwise (e.g. verifying an authored question). */
  jobId: string | null;
}

/**
 * Build an observer that records every AI call attempt for `ctx`.
 *
 * Returns:
 * - `observer`: pass it to createGenerator(); it runs once per attempt.
 * - `totals`: a live object that the observer keeps updating —
 *   `costUsdMicros` (sum of cost in micro-USD), `calls` (attempts), `failedCalls` (attempts that failed).
 *
 * The observer waits for the DB insert to finish before it returns.
 */
export const createLedgerObserver = (ctx: LedgerContext, onAttempt?: AttemptObserver) => {
  const totals = { costUsdMicros: 0, calls: 0, failedCalls: 0 };
  const observer: AttemptObserver = async (a) => {
    // Price this attempt from its token counts and MODEL_PRICING (result in micro-USD).
    const cost = costUsdMicros(a.model, a.inputTokens, a.outputTokens);
    totals.costUsdMicros += cost;
    totals.calls++;
    if (!a.success) totals.failedCalls++;
    // One ledger row per attempt, failed attempts included (they can still cost tokens).
    await repo.insertLedgerRow({
      ...ctx,
      provider: a.provider,
      model: a.model,
      purpose: a.purpose,
      inputTokens: a.inputTokens,
      outputTokens: a.outputTokens,
      costUsdMicros: cost,
      latencyMs: a.latencyMs,
      success: a.success,
    });
    // Optional extra listener (the worker pipeline trace prints one line per attempt).
    await onAttempt?.(a);
  };
  return { observer, totals };
};

/**
 * A QuestionGenerator whose every call attempt is written to the ledger for `ctx`.
 *
 * @param ctx  Who the calls are charged to.
 * @param opts Normal createGenerator() options, except `observer` (we supply our own).
 * @param onAttempt Optional: also called for every attempt, after its ledger row is written.
 * @returns `{ generator, totals }` — use `generator` for AI calls and read `totals` for the cost so far.
 */
export const createMeteredGenerator = (
  ctx: LedgerContext,
  opts: Omit<CreateGeneratorOptions, 'observer'> = {},
  onAttempt?: AttemptObserver,
) => {
  const { observer, totals } = createLedgerObserver(ctx, onAttempt);
  return { generator: createGenerator({ ...opts, observer }), totals };
};
