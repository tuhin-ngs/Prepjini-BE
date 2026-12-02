import { env } from '../config/env';
import { logger } from '../config/logger';
import type { AiProvider, AiPurpose } from '../shared/enums';
import { AiError } from './errors';
import { generationSystemPrompt, generationUserPrompt, verificationPrompt } from './prompts';
import { withRetry, type RetryOptions } from './retry';
import { parseGenerationResponse, parseVerificationResponse } from './schemas';
import type {
  AttemptObserver,
  GeneratedQuestion,
  GenerationSpec,
  QuestionGenerator,
  UsageInfo,
  VerificationResult,
  VerifyInput,
} from './types';

/** One raw provider response: model text + token usage. */
export interface RawResult {
  text: string | undefined | null;
  usage: UsageInfo;
}

/**
 * Shared logic for every provider: builds prompts, validates output, applies the retry policy,
 * and reports EVERY attempt (success or failure) to the observer that writes ai_usage_ledger.
 * Providers implement only the raw calls.
 */
export abstract class BaseGenerator implements QuestionGenerator {
  abstract readonly provider: AiProvider;

  constructor(
    protected readonly observer?: AttemptObserver,
    protected readonly retry: RetryOptions = {},
  ) {}

  /** Model id used for `purpose` (from config only; spec §6.2). */
  abstract modelFor(purpose: AiPurpose): string;
  protected abstract callGenerate(spec: GenerationSpec, system: string, user: string): Promise<RawResult>;
  protected abstract callVerify(q: VerifyInput, prompt: string): Promise<RawResult>;
  protected abstract callEmbed(texts: string[]): Promise<{ vectors: number[][]; usage: UsageInfo }>;

  private async report(purpose: AiPurpose, usage: UsageInfo, success: boolean) {
    if (!this.observer) return;
    try {
      await this.observer({ provider: this.provider, purpose, success, ...usage });
    } catch (err) {
      // Never fail an AI call because the ledger write failed; log it loudly instead.
      logger.error('[ai] usage ledger write failed', { purpose, error: (err as Error).message });
    }
  }

  /** Run one attempt: report it with real usage if the provider answered, zero usage otherwise. */
  private async attempt<R extends { usage: UsageInfo }, T>(
    purpose: AiPurpose,
    call: () => Promise<R>,
    finish: (raw: R) => T,
  ): Promise<T> {
    const started = Date.now();
    let usage: UsageInfo | undefined;
    try {
      const raw = await call();
      usage = raw.usage;
      const out = finish(raw);
      await this.report(purpose, usage, true);
      return out;
    } catch (err) {
      await this.report(
        purpose,
        usage ?? {
          model: this.safeModel(purpose),
          inputTokens: 0,
          outputTokens: 0,
          latencyMs: Date.now() - started,
        },
        false,
      );
      throw err;
    }
  }

  private safeModel(purpose: AiPurpose) {
    try {
      return this.modelFor(purpose);
    } catch {
      return 'unknown';
    }
  }

  async generate(spec: GenerationSpec) {
    if (spec.count < 1 || spec.count > 10) throw new AiError('fatal', 'count must be 1–10 per call');
    const system = generationSystemPrompt(spec);
    const user = generationUserPrompt(spec);
    return withRetry<{ items: GeneratedQuestion[]; rejected: number; usage: UsageInfo }>(
      () =>
        this.attempt(
          'generate',
          () => this.callGenerate(spec, system, user),
          (raw) => ({ ...parseGenerationResponse(raw.text), usage: raw.usage }),
        ),
      this.retry,
    );
  }

  async verify(q: VerifyInput) {
    // Defence in depth for US-2.4: only these four fields reach the provider.
    const input: VerifyInput = { stem: q.stem, options: q.options, language: q.language, grades: q.grades };
    const prompt = verificationPrompt(input);
    return withRetry<{ result: VerificationResult; usage: UsageInfo }>(
      () =>
        this.attempt(
          'verify',
          () => this.callVerify(input, prompt),
          (raw) => ({ result: parseVerificationResponse(raw.text), usage: raw.usage }),
        ),
      this.retry,
    );
  }

  async embed(texts: string[]) {
    if (texts.length === 0) {
      return {
        vectors: [],
        usage: { model: this.safeModel('embed'), inputTokens: 0, outputTokens: 0, latencyMs: 0 },
      };
    }
    return withRetry(
      () =>
        this.attempt(
          'embed',
          () => this.callEmbed(texts),
          (raw) => {
            if (
              raw.vectors.length !== texts.length ||
              raw.vectors.some((v) => v.length !== env.EMBEDDING_DIM)
            ) {
              throw new AiError(
                'fatal',
                `Embedding size mismatch: expected ${texts.length} × ${env.EMBEDDING_DIM}`,
              );
            }
            return raw;
          },
        ),
      this.retry,
    );
  }
}

/** Rough token estimate (≈ 4 chars per token) for providers that report no usage. */
export const estimateTokens = (...texts: string[]) => Math.ceil(texts.reduce((n, t) => n + t.length, 0) / 4);
