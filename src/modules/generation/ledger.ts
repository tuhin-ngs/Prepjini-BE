import { costUsdMicros, createGenerator, type AttemptObserver, type CreateGeneratorOptions } from '../../ai';
import * as repo from './repo';

/**
 * Metering (spec §6.1 "every call is metered"): an AttemptObserver that writes one
 * ai_usage_ledger row per provider attempt, priced from MODEL_PRICING, and keeps a running
 * total so a job can add its own cost to generation_jobs.cost_usd_micros.
 */
export interface LedgerContext {
  tenantId: string;
  userId: string | null;
  jobId: string | null;
}

export const createLedgerObserver = (ctx: LedgerContext) => {
  const totals = { costUsdMicros: 0, calls: 0, failedCalls: 0 };
  const observer: AttemptObserver = async (a) => {
    const cost = costUsdMicros(a.model, a.inputTokens, a.outputTokens);
    totals.costUsdMicros += cost;
    totals.calls++;
    if (!a.success) totals.failedCalls++;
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
  };
  return { observer, totals };
};

/** A QuestionGenerator whose every call attempt is written to the ledger for `ctx`. */
export const createMeteredGenerator = (
  ctx: LedgerContext,
  opts: Omit<CreateGeneratorOptions, 'observer'> = {},
) => {
  const { observer, totals } = createLedgerObserver(ctx);
  return { generator: createGenerator({ ...opts, observer }), totals };
};
