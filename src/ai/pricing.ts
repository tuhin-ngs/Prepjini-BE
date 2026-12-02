import { env } from '../config/env';
import { logger } from '../config/logger';

/**
 * Cost of a call from MODEL_PRICING (spec §19): JSON `{"<model-id>": {"input": USD/1M, "output": USD/1M}}`.
 * USD per 1M tokens equals micro-USD per token, so cost_usd_micros = in·input + out·output.
 * Unknown models (and the fake/ollama providers) cost 0.
 *
 * Who uses it: the generation module's ledger observer (src/modules/generation/ledger.ts), which
 * prices each attempt when it writes a row to ai_usage_ledger; those stored costs are what the
 * daily AI budget adds up. Prices live in config (not code) so they can change without a code change.
 */
/** Model id → price per 1M tokens in USD, separately for input (prompt) and output tokens. */
export type PricingTable = Record<string, { input: number; output: number }>;

/**
 * Parse the MODEL_PRICING JSON string into a PricingTable.
 * Never throws: an empty string becomes `{}`, and invalid JSON (or a non-object value) also
 * becomes `{}` (invalid JSON is logged as a warning), which means every cost is recorded as 0.
 */
export const parsePricing = (raw: string): PricingTable => {
  try {
    const parsed = JSON.parse(raw || '{}') as PricingTable;
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    logger.warn('[ai] MODEL_PRICING is not valid JSON; all AI costs will be recorded as 0');
    return {};
  }
};

/** Cached pricing table; parsed from env on first use and then reused. */
let table: PricingTable | undefined;
/** Return the cached table, parsing MODEL_PRICING the first time it is needed. */
const pricing = () => (table ??= parsePricing(env.MODEL_PRICING));

/**
 * Cost of one call in micro-USD (1 USD = 1 000 000 micros), rounded to a whole number.
 *
 * @param model        Model id exactly as used in the call (the key in the pricing table).
 * @param inputTokens  Prompt tokens.
 * @param outputTokens Output tokens, including thinking tokens.
 * @param prices       Pricing table; defaults to MODEL_PRICING from env (tests pass their own).
 * @returns 0 when the model is not in the table; a missing input/output price counts as 0.
 */
export const costUsdMicros = (
  model: string,
  inputTokens: number,
  outputTokens: number,
  prices: PricingTable = pricing(),
): number => {
  const p = prices[model];
  if (!p) return 0;
  return Math.round(inputTokens * (p.input ?? 0) + outputTokens * (p.output ?? 0));
};
