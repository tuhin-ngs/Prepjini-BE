import type { GenerateContentResponse, GoogleGenAI } from '@google/genai' with {
  'resolution-mode': 'import',
};
import { env } from '../config/env';
import type { AiPurpose } from '../shared/enums';
import { BaseGenerator, estimateTokens, type RawResult } from './base';
import { AiError, kindForStatus } from './errors';
import type { RetryOptions } from './retry';
import { generationJsonSchema, verificationJsonSchema } from './schemas';
import type { AttemptObserver, GenerationSpec, UsageInfo, VerifyInput } from './types';

/**
 * Google Gemini via the official @google/genai SDK (spec §6.2). The production provider
 * (AI_PROVIDER=gemini), created by createGenerator() in index.ts.
 * - Dev/staging: Developer API with GEMINI_API_KEY (paid tier only).
 * - Production: Vertex AI when GEMINI_API_KEY is empty and GOOGLE_CLOUD_PROJECT is set
 *   (credentials from GOOGLE_APPLICATION_CREDENTIALS). Same code, config only.
 * Model ids come only from config. Thinking tokens are billed as output, so they are added in.
 *
 * This class only makes the raw calls and maps SDK results/errors; prompts, validation,
 * retries and ledger reporting come from BaseGenerator.
 */
/** Per-request timeout for every Gemini call, in milliseconds (60 s). A timeout is retried as transient. */
const TIMEOUT_MS = 60_000;

/**
 * The SDK is ESM-only (types); load it with a dynamic import, which works from CommonJS.
 * The `import type ... with { 'resolution-mode': 'import' }` lines only borrow the types; the real
 * module is loaded at runtime by loadGenai() the first time a call needs it.
 */
type GenaiModule = typeof import('@google/genai', { with: { 'resolution-mode': 'import' } });
/** Cached import promise, so the SDK is loaded only once per process. */
let genaiModule: Promise<GenaiModule> | undefined;
/** Load the SDK on first use and reuse the same promise afterwards. */
const loadGenai = () => (genaiModule ??= import('@google/genai'));
/**
 * Finish reasons that mean Gemini refused or cut the answer for policy reasons (safety, banned
 * content, blocklist, sensitive personal data, or copying protected text). These become a
 * 'blocked' error, which is not retried. Other finish reasons (e.g. a normal stop) pass through.
 */
const BLOCK_REASONS = new Set(['SAFETY', 'PROHIBITED_CONTENT', 'BLOCKLIST', 'SPII', 'RECITATION']);

export class GeminiGenerator extends BaseGenerator {
  readonly provider = 'gemini' as const;
  /** SDK client, created lazily on the first call (see getClient). */
  private client?: GoogleGenAI;

  /**
   * Fails fast at start-up when there are no credentials at all, instead of failing on the first job.
   * @throws AiError('fatal') when neither GEMINI_API_KEY nor GOOGLE_CLOUD_PROJECT is set.
   */
  constructor(observer?: AttemptObserver, retry?: RetryOptions) {
    super(observer, retry);
    if (!env.GEMINI_API_KEY && !env.GOOGLE_CLOUD_PROJECT) {
      throw new AiError(
        'fatal',
        'AI_PROVIDER=gemini needs GEMINI_API_KEY (or GOOGLE_CLOUD_PROJECT for Vertex AI)',
      );
    }
  }

  /**
   * Return the SDK client, creating it on first use.
   * - GEMINI_API_KEY set → Gemini Developer API with that key.
   * - Otherwise → Vertex AI for GOOGLE_CLOUD_PROJECT in GOOGLE_CLOUD_LOCATION (default
   *   'asia-south1', Mumbai). Vertex credentials are found by the Google libraries themselves.
   */
  private async getClient(): Promise<GoogleGenAI> {
    if (this.client) return this.client;
    const { GoogleGenAI } = await loadGenai();
    this.client = env.GEMINI_API_KEY
      ? new GoogleGenAI({ apiKey: env.GEMINI_API_KEY })
      : new GoogleGenAI({
          vertexai: true,
          project: env.GOOGLE_CLOUD_PROJECT,
          location: env.GOOGLE_CLOUD_LOCATION ?? 'asia-south1',
        });
    return this.client;
  }

  /**
   * Model id for each purpose, from GEMINI_GEN_MODEL / GEMINI_VERIFY_MODEL / GEMINI_EMBED_MODEL.
   * @throws AiError('fatal') naming the missing env variable when it is not set.
   */
  modelFor(purpose: AiPurpose) {
    const model =
      purpose === 'generate'
        ? env.GEMINI_GEN_MODEL
        : purpose === 'verify'
          ? env.GEMINI_VERIFY_MODEL
          : env.GEMINI_EMBED_MODEL;
    if (!model)
      throw new AiError(
        'fatal',
        `GEMINI_${purpose === 'generate' ? 'GEN' : purpose.toUpperCase()}_MODEL is not set`,
      );
    return model;
  }

  /**
   * Turn SDK/network errors into AiError (429/5xx/timeouts retry; 400 does not).
   * - an AiError is passed through unchanged;
   * - an SDK ApiError is mapped by its HTTP status (kindForStatus);
   * - anything else (network failure, timeout) becomes 'transient'.
   * Only the status / error name goes into the message, never the raw provider text (spec §6.2).
   */
  private async call<T>(fn: (client: GoogleGenAI) => Promise<T>): Promise<T> {
    const client = await this.getClient();
    const { ApiError } = await loadGenai();
    try {
      return await fn(client);
    } catch (err) {
      if (err instanceof AiError) throw err;
      if (err instanceof ApiError)
        throw new AiError(kindForStatus(err.status), `Gemini error ${err.status}`, err.status);
      throw new AiError('transient', `Gemini call failed: ${(err as Error).name}`);
    }
  }

  /**
   * Build UsageInfo from the response's usageMetadata.
   * Output tokens = answer tokens (candidatesTokenCount) + thinking tokens (thoughtsTokenCount).
   * "Thinking" models reason internally before answering; those hidden tokens are not in the
   * answer text but ARE billed at the output price, so we add them to get the true cost.
   * Missing counts are treated as 0.
   */
  private usage(model: string, res: GenerateContentResponse, started: number): UsageInfo {
    const u = res.usageMetadata;
    return {
      model,
      inputTokens: u?.promptTokenCount ?? 0,
      outputTokens: (u?.candidatesTokenCount ?? 0) + (u?.thoughtsTokenCount ?? 0),
      latencyMs: Date.now() - started,
    };
  }

  /**
   * Throw AiError('blocked') if Gemini blocked the request or the answer. Two places to check:
   * 1. `promptFeedback.blockReason`: the PROMPT itself was blocked (no answer at all).
   * 2. the first candidate's `finishReason`: the ANSWER was stopped for one of BLOCK_REASONS.
   * Note: this throws before BaseGenerator sees a result, so a blocked attempt is reported
   * with zero tokens.
   */
  private assertNotBlocked(res: GenerateContentResponse) {
    const block = res.promptFeedback?.blockReason;
    const finish = res.candidates?.[0]?.finishReason;
    if (block || (finish && BLOCK_REASONS.has(String(finish)))) {
      throw new AiError('blocked', `Gemini blocked the response (${block ?? finish})`);
    }
  }

  /**
   * One generation request: system prompt as `systemInstruction`, user prompt as content,
   * JSON output forced by `responseJsonSchema`. Temperature 0.7 gives some variety between
   * questions. Returns the raw text; BaseGenerator validates it.
   */
  protected async callGenerate(_spec: GenerationSpec, system: string, user: string): Promise<RawResult> {
    const model = this.modelFor('generate');
    const started = Date.now();
    const res = await this.call((client) =>
      client.models.generateContent({
        model,
        contents: user,
        config: {
          systemInstruction: system,
          responseMimeType: 'application/json',
          responseJsonSchema: generationJsonSchema,
          temperature: 0.7,
          httpOptions: { timeout: TIMEOUT_MS },
        },
      }),
    );
    this.assertNotBlocked(res);
    return { text: res.text, usage: this.usage(model, res, started) };
  }

  /**
   * One verification request. Temperature 0 = as consistent as possible (we want the model's
   * best answer, not variety). If GEMINI_VERIFY_THINKING_BUDGET is set, it caps how many
   * thinking tokens the model may use (thinking is billed as output); if unset, the model's
   * default thinking behaviour applies.
   */
  protected async callVerify(_q: VerifyInput, prompt: string): Promise<RawResult> {
    const model = this.modelFor('verify');
    const started = Date.now();
    const res = await this.call((client) =>
      client.models.generateContent({
        model,
        contents: prompt,
        config: {
          responseMimeType: 'application/json',
          responseJsonSchema: verificationJsonSchema,
          temperature: 0,
          ...(env.GEMINI_VERIFY_THINKING_BUDGET !== undefined
            ? { thinkingConfig: { thinkingBudget: env.GEMINI_VERIFY_THINKING_BUDGET } }
            : {}),
          httpOptions: { timeout: TIMEOUT_MS },
        },
      }),
    );
    this.assertNotBlocked(res);
    return { text: res.text, usage: this.usage(model, res, started) };
  }

  /**
   * Embed all texts in one request. `SEMANTIC_SIMILARITY` tunes the vectors for comparing texts
   * with each other (our near-duplicate check); `outputDimensionality` asks for EMBEDDING_DIM
   * numbers so they fit the pgvector column. A missing embedding/values becomes an empty list,
   * which BaseGenerator.embed then rejects as a size mismatch.
   */
  protected async callEmbed(texts: string[]) {
    const model = this.modelFor('embed');
    const started = Date.now();
    const res = await this.call((client) =>
      client.models.embedContent({
        model,
        contents: texts,
        config: {
          taskType: 'SEMANTIC_SIMILARITY',
          outputDimensionality: env.EMBEDDING_DIM,
          httpOptions: { timeout: TIMEOUT_MS },
        },
      }),
    );
    return {
      vectors: (res.embeddings ?? []).map((e) => e.values ?? []),
      // The embed API reports no token counts; estimate (embedding cost is negligible, spec §6.9).
      usage: {
        model,
        inputTokens: estimateTokens(...texts),
        outputTokens: 0,
        latencyMs: Date.now() - started,
      },
    };
  }
}
