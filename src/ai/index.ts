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
 *
 * Other modules should import from 'src/ai' (this file), not from the individual files; the
 * re-exports at the bottom are the public API of the AI layer.
 */
/** Options for createGenerator(). All optional; defaults come from env. */
export interface CreateGeneratorOptions {
  /** Force a provider (mostly for tests). Default: env.AI_PROVIDER. */
  provider?: AiProvider;
  /** Receives every call attempt, e.g. to write ai_usage_ledger rows. */
  observer?: AttemptObserver;
  /** Override retry limits/timing (tests use this to avoid real waits). */
  retry?: RetryOptions;
  /** FakeGenerator only: chaos switches for tests. */
  fake?: FakeOptions;
}

/**
 * Create the QuestionGenerator for the chosen provider.
 * @throws AiError('fatal') from the GeminiGenerator constructor when Gemini has no credentials.
 */
export const createGenerator = (opts: CreateGeneratorOptions = {}): QuestionGenerator => {
  const provider = opts.provider ?? env.AI_PROVIDER;
  switch (provider) {
    case 'gemini':
      return new GeminiGenerator(opts.observer, opts.retry);
    case 'ollama':
      return new OllamaGenerator(opts.observer, opts.retry);
    case 'fake':
      // When opts.retry is not given, FakeGenerator uses its own default (no backoff wait).
      return new FakeGenerator(opts.fake, opts.observer, opts.retry);
  }
};

// Public API of the AI layer.
export * from './types';
export { AiError } from './errors';
export { PROMPT_VERSION } from './prompts';
export { costUsdMicros } from './pricing';
export { embeddingText, cosine, toPgVector } from './embedding';
export type { FakeOptions } from './fake';
