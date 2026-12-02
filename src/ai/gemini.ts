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
 * Google Gemini via the official @google/genai SDK (spec §6.2).
 * - Dev/staging: Developer API with GEMINI_API_KEY (paid tier only).
 * - Production: Vertex AI when GEMINI_API_KEY is empty and GOOGLE_CLOUD_PROJECT is set
 *   (credentials from GOOGLE_APPLICATION_CREDENTIALS). Same code, config only.
 * Model ids come only from config. Thinking tokens are billed as output, so they are added in.
 */
const TIMEOUT_MS = 60_000;

/** The SDK is ESM-only (types); load it with a dynamic import, which works from CommonJS. */
type GenaiModule = typeof import('@google/genai', { with: { 'resolution-mode': 'import' } });
let genaiModule: Promise<GenaiModule> | undefined;
const loadGenai = () => (genaiModule ??= import('@google/genai'));
const BLOCK_REASONS = new Set(['SAFETY', 'PROHIBITED_CONTENT', 'BLOCKLIST', 'SPII', 'RECITATION']);

export class GeminiGenerator extends BaseGenerator {
  readonly provider = 'gemini' as const;
  private client?: GoogleGenAI;

  constructor(observer?: AttemptObserver, retry?: RetryOptions) {
    super(observer, retry);
    if (!env.GEMINI_API_KEY && !env.GOOGLE_CLOUD_PROJECT) {
      throw new AiError(
        'fatal',
        'AI_PROVIDER=gemini needs GEMINI_API_KEY (or GOOGLE_CLOUD_PROJECT for Vertex AI)',
      );
    }
  }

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

  /** Turn SDK/network errors into AiError (429/5xx/timeouts retry; 400 does not). */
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

  private usage(model: string, res: GenerateContentResponse, started: number): UsageInfo {
    const u = res.usageMetadata;
    return {
      model,
      inputTokens: u?.promptTokenCount ?? 0,
      outputTokens: (u?.candidatesTokenCount ?? 0) + (u?.thoughtsTokenCount ?? 0),
      latencyMs: Date.now() - started,
    };
  }

  private assertNotBlocked(res: GenerateContentResponse) {
    const block = res.promptFeedback?.blockReason;
    const finish = res.candidates?.[0]?.finishReason;
    if (block || (finish && BLOCK_REASONS.has(String(finish)))) {
      throw new AiError('blocked', `Gemini blocked the response (${block ?? finish})`);
    }
  }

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
