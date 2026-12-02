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

/**
 * BaseGenerator: the shared half of every AI provider (spec §6.2/§6.3).
 *
 * Flow for each public call (generate / verify / embed):
 *   build prompt (prompts.ts) → withRetry (retry.ts) → attempt() → provider's call*() →
 *   validate (schemas.ts) → report the attempt to the observer (ai_usage_ledger) → return.
 *
 * Concrete providers (fake.ts, gemini.ts, ollama.ts) extend this class and implement only the
 * raw calls, so prompts, validation, retries and metering behave the same on every provider.
 */

/** One raw provider response: model text + token usage. */
export interface RawResult {
  /** The model's raw answer text (expected to be JSON). May be empty/missing; parsing handles that. */
  text: string | undefined | null;
  /** Tokens and time used by this one call. */
  usage: UsageInfo;
}

/**
 * Shared logic for every provider: builds prompts, validates output, applies the retry policy,
 * and reports EVERY attempt (success or failure) to the observer that writes ai_usage_ledger.
 * Providers implement only the raw calls.
 */
export abstract class BaseGenerator implements QuestionGenerator {
  /** Provider name, set by each subclass ('gemini' | 'ollama' | 'fake'). */
  abstract readonly provider: AiProvider;

  /**
   * @param observer Optional callback that receives every attempt (used to write ai_usage_ledger).
   *                 Without it, nothing is metered (fine for quick scripts and some tests).
   * @param retry    Retry limits / test hooks passed through to withRetry.
   */
  constructor(
    protected readonly observer?: AttemptObserver,
    protected readonly retry: RetryOptions = {},
  ) {}

  /**
   * Model id used for `purpose` (from config only; spec §6.2).
   * May throw a fatal AiError when the model is not configured.
   */
  abstract modelFor(purpose: AiPurpose): string;
  /** Send one generation request (system + user prompt). Return raw text + usage; throw AiError on failure. */
  protected abstract callGenerate(spec: GenerationSpec, system: string, user: string): Promise<RawResult>;
  /** Send one verification request. Return raw text + usage; throw AiError on failure. */
  protected abstract callVerify(q: VerifyInput, prompt: string): Promise<RawResult>;
  /** Embed all `texts` in one request; vectors must be in the same order as `texts`. */
  protected abstract callEmbed(texts: string[]): Promise<{ vectors: number[][]; usage: UsageInfo }>;

  /**
   * Send one AttemptRecord to the observer (if any).
   * Never throws: a failing ledger write is logged and swallowed.
   */
  private async report(purpose: AiPurpose, usage: UsageInfo, success: boolean) {
    if (!this.observer) return;
    try {
      await this.observer({ provider: this.provider, purpose, success, ...usage });
    } catch (err) {
      // Never fail an AI call because the ledger write failed; log it loudly instead.
      logger.error('[ai] usage ledger write failed', { purpose, error: (err as Error).message });
    }
  }

  /**
   * Run one attempt: report it with real usage if the provider answered, zero usage otherwise.
   *
   * Why failed attempts are still reported with real token usage: the provider bills us for
   * every answer it sends, even when that answer turns out to be broken JSON or a bad shape. If
   * we only metered successes, the ledger (and the daily budget) would under-count real spend.
   *
   * Walkthrough:
   * 1. Remember the start time (used for latency when the call itself fails).
   * 2. `call()` does the raw provider request. If it returns, keep its real `usage` at once,
   *    BEFORE validating.
   * 3. `finish(raw)` validates/converts the response. It may throw (e.g. a schema error).
   * 4. Success → report success=true with the real usage and return the result.
   * 5. Any error →
   *    - provider answered but validation failed: report success=false WITH the real usage
   *      saved in step 2 (we were billed for it);
   *    - provider never answered (network error, 429, block...): report success=false with
   *      0 tokens and the time spent so far.
   *    Then re-throw so withRetry can decide whether to try again. Each retry is a new attempt,
   *    so it is reported separately.
   *
   * @param purpose 'generate' | 'verify' | 'embed' (for the ledger row).
   * @param call    The raw provider call.
   * @param finish  Turns the raw response into the final result (validation lives here).
   */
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

  /**
   * modelFor() that never throws: returns 'unknown' when the model is not configured.
   * Used where we only need a label (ledger rows, empty embed results), so a config problem does
   * not hide the original error.
   */
  private safeModel(purpose: AiPurpose) {
    try {
      return this.modelFor(purpose);
    } catch {
      return 'unknown';
    }
  }

  /**
   * Write `spec.count` questions (QuestionGenerator.generate).
   * Prompts are built once and reused for every retry.
   * @throws AiError('fatal') at once if `count` is outside 1..10 (one call returns at most 10).
   * @throws AiError from the provider once the retry policy gives up.
   */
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

  /**
   * Solve one question independently (QuestionGenerator.verify).
   * @throws AiError from the provider / validation once the retry policy gives up.
   */
  async verify(q: VerifyInput) {
    // Defence in depth for US-2.4: only these four fields reach the provider.
    // (A caller might pass a full question object with the key; we copy only the safe fields.)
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

  /**
   * Embed texts (QuestionGenerator.embed).
   * Returns early with no vectors and zero usage for an empty list (no provider call, nothing
   * reported). Otherwise checks that we got exactly one vector per text and that every vector
   * has EMBEDDING_DIM numbers (it must fit the pgvector column).
   * @throws AiError('fatal') on a size mismatch (a config problem, so retrying would not help).
   */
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

/**
 * Rough token estimate (≈ 4 chars per token) for providers that report no usage.
 * Adds up the length of all texts and rounds up. Only an approximation; used by the fake
 * provider, the Gemini embed call and the Ollama fake-embed fallback.
 */
export const estimateTokens = (...texts: string[]) => Math.ceil(texts.reduce((n, t) => n + t.length, 0) / 4);
