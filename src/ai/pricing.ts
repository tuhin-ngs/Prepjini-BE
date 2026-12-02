import { env } from '../config/env';
import { logger } from '../config/logger';

/**
 * Cost of a call from MODEL_PRICING (spec §19): JSON `{"<model-id>": {"input": USD/1M, "output": USD/1M}}`.
 * USD per 1M tokens equals micro-USD per token, so cost_usd_micros = in·input + out·output.
 * Unknown models (and the fake/ollama providers) cost 0.
 */
export type PricingTable = Record<string, { input: number; output: number }>;

export const parsePricing = (raw: string): PricingTable => {
  try {
    const parsed = JSON.parse(raw || '{}') as PricingTable;
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    logger.warn('[ai] MODEL_PRICING is not valid JSON; all AI costs will be recorded as 0');
    return {};
  }
};

let table: PricingTable | undefined;
const pricing = () => (table ??= parsePricing(env.MODEL_PRICING));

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
