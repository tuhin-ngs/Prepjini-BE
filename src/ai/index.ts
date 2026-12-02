import { env } from '../config/env';
import type { AiProvider } from '../shared/enums';
import { FakeGenerator, type FakeOptions } from './fake';
import { GeminiGenerator } from './gemini';
import { OllamaGenerator } from './ollama';
import type { RetryOptions } from './retry';
import type { AttemptObserver, QuestionGenerator } from './types';

/**
 * Entry point of the AI layer: pick the provider from AI_PROVIDER (gemini | fake | ollama).
 * Business code only ever sees QuestionGenerator (spec §6.1 "provider-agnostic").
 * Pass `observer` to record every call attempt (the generation module writes ai_usage_ledger).
 */
export interface CreateGeneratorOptions {
  provider?: AiProvider;
  observer?: AttemptObserver;
  retry?: RetryOptions;
  /** FakeGenerator only: chaos switches for tests. */
  fake?: FakeOptions;
}

export const createGenerator = (opts: CreateGeneratorOptions = {}): QuestionGenerator => {
  const provider = opts.provider ?? env.AI_PROVIDER;
  switch (provider) {
    case 'gemini':
      return new GeminiGenerator(opts.observer, opts.retry);
    case 'ollama':
      return new OllamaGenerator(opts.observer, opts.retry);
    case 'fake':
      return new FakeGenerator(opts.fake, opts.observer, opts.retry);
  }
};

export * from './types';
export { AiError } from './errors';
export { PROMPT_VERSION } from './prompts';
export { costUsdMicros } from './pricing';
export { embeddingText, cosine, toPgVector } from './embedding';
export type { FakeOptions } from './fake';
