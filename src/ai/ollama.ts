import { env } from '../config/env';
import { logger } from '../config/logger';
import type { AiPurpose } from '../shared/enums';
import { BaseGenerator, estimateTokens, type RawResult } from './base';
import { fakeEmbed } from './embedding';
import { AiError, kindForStatus } from './errors';
import type { RetryOptions } from './retry';
import { generationJsonSchema, verificationJsonSchema } from './schemas';
import type { AttemptObserver, GenerationSpec, VerifyInput } from './types';

/**
 * Local models through Ollama (AI_PROVIDER=ollama), for offline dev runs only: the env loader
 * refuses it in production, and its results never count for the acceptance numbers.
 * Defaults: gemma3:4b writes, qwen3:4b checks (thinking off unless OLLAMA_VERIFY_THINK=true),
 * embeddinggemma embeds (768 dims). Until the embed model is pulled, embed() falls back to
 * the deterministic fake embedder and logs a warning once.
 *
 * Talks to the Ollama HTTP API at OLLAMA_URL with plain fetch (no SDK). Like the other providers,
 * it only makes the raw calls; BaseGenerator does prompts, validation, retries and metering.
 * Local models are free, so these calls cost 0 in the ledger (no MODEL_PRICING entry).
 */
/** Per-request timeout in milliseconds (3 minutes). */
const TIMEOUT_MS = 180_000; // CPU inference is slow

/** The parts of Ollama's /api/chat response we use. */
interface ChatResponse {
  /** The model's reply; `content` holds the JSON text. */
  message?: { content?: string };
  /** Prompt (input) token count. */
  prompt_eval_count?: number;
  /** Generated (output) token count. */
  eval_count?: number;
}
/** The parts of Ollama's /api/embed response we use. */
interface EmbedResponse {
  /** One vector per input text, in input order. */
  embeddings?: number[][];
  /** Input token count. */
  prompt_eval_count?: number;
}

export class OllamaGenerator extends BaseGenerator {
  readonly provider = 'ollama' as const;
  /**
   * true = use fakeEmbed instead of Ollama for embeddings. Starts true when OLLAMA_EMBED_MODEL is
   * empty, and switches to true (for the life of this instance) the first time Ollama says the
   * embed model is not found (404).
   */
  private embedFallback = !env.OLLAMA_EMBED_MODEL;
  /** Whether the "using fake embeddings" warning was already logged (log it only once). */
  private warned = false;

  constructor(observer?: AttemptObserver, retry?: RetryOptions) {
    super(observer, retry);
  }

  /**
   * Model ids from config. For embed, returns a clear label while the fake fallback is active,
   * so ledger rows show that the vectors were not from a real model.
   */
  modelFor(purpose: AiPurpose) {
    if (purpose === 'generate') return env.OLLAMA_GEN_MODEL;
    if (purpose === 'verify') return env.OLLAMA_VERIFY_MODEL;
    return this.embedFallback ? 'fake-embed (ollama fallback)' : env.OLLAMA_EMBED_MODEL;
  }

  /**
   * POST JSON to the Ollama server and return the parsed JSON body.
   * Errors are mapped to AiError:
   * - server not reachable / timed out → 'transient' (it may be starting up);
   * - 404 → 'fatal' with a hint to `ollama pull` the model (callEmbed uses this status to
   *   switch to the fallback);
   * - any other non-2xx → kind by status (5xx/429 transient, other 4xx fatal).
   * Only the first 200 characters of the error body are kept, to keep logs short.
   */
  private async post<T>(path: string, body: unknown): Promise<T> {
    let res: Response;
    try {
      res = await fetch(`${env.OLLAMA_URL}${path}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
    } catch (err) {
      throw new AiError('transient', `Ollama is not reachable at ${env.OLLAMA_URL} (${(err as Error).name})`);
    }
    if (!res.ok) {
      const detail = (await res.text().catch(() => '')).slice(0, 200);
      if (res.status === 404)
        throw new AiError('fatal', `Ollama model not found (run "ollama pull …"): ${detail}`, 404);
      throw new AiError(kindForStatus(res.status), `Ollama error ${res.status}: ${detail}`, res.status);
    }
    return (await res.json()) as T;
  }

  /**
   * One non-streaming chat request, shared by generate and verify.
   * - `format`: the JSON Schema; Ollama uses it to force the reply into that shape.
   * - temperature 0.7 for generate (variety), 0 for verify (consistent answers).
   * - `think` (verify only): turns the model's "thinking" mode on/off for models that support it
   *   (e.g. qwen3). Off by default (OLLAMA_VERIFY_THINK=false) because thinking is very slow on CPU.
   * Returns the reply text plus usage from Ollama's own token counts (0 if missing).
   */
  private async chat(
    purpose: 'generate' | 'verify',
    messages: { role: string; content: string }[],
    format: unknown,
  ) {
    const model = this.modelFor(purpose);
    const started = Date.now();
    const res = await this.post<ChatResponse>('/api/chat', {
      model,
      messages,
      format,
      stream: false,
      options: { temperature: purpose === 'generate' ? 0.7 : 0 },
      ...(purpose === 'verify' ? { think: env.OLLAMA_VERIFY_THINK } : {}),
    });
    return {
      text: res.message?.content,
      usage: {
        model,
        inputTokens: res.prompt_eval_count ?? 0,
        outputTokens: res.eval_count ?? 0,
        latencyMs: Date.now() - started,
      },
    };
  }

  /** Generation: system + user messages, reply forced to the generation schema. */
  protected callGenerate(_spec: GenerationSpec, system: string, user: string): Promise<RawResult> {
    return this.chat(
      'generate',
      [
        { role: 'system', content: system },
        { role: 'user', content: user },
      ],
      generationJsonSchema,
    );
  }

  /** Verification: one user message, reply forced to the verification schema. */
  protected callVerify(_q: VerifyInput, prompt: string): Promise<RawResult> {
    return this.chat('verify', [{ role: 'user', content: prompt }], verificationJsonSchema);
  }

  /**
   * Embeddings with an automatic fallback:
   * 1. If the fallback is not active, call Ollama's /api/embed with all texts.
   *    - Success → return the real vectors.
   *    - 404 (model not pulled yet) → switch the fallback on for good and continue below.
   *    - Any other error → re-throw (normal retry policy applies).
   * 2. Fallback: log a one-time warning, then return fakeEmbed vectors (EMBEDDING_DIM long) with
   *    estimated tokens. These only catch near-identical wording, not paraphrases, so dedupe is
   *    weaker until `ollama pull embeddinggemma` is run.
   */
  protected async callEmbed(texts: string[]) {
    if (!this.embedFallback) {
      const started = Date.now();
      try {
        const res = await this.post<EmbedResponse>('/api/embed', {
          model: env.OLLAMA_EMBED_MODEL,
          input: texts,
        });
        return {
          vectors: res.embeddings ?? [],
          usage: {
            model: env.OLLAMA_EMBED_MODEL,
            inputTokens: res.prompt_eval_count ?? 0,
            outputTokens: 0,
            latencyMs: Date.now() - started,
          },
        };
      } catch (err) {
        if (!(err instanceof AiError && err.status === 404)) throw err;
        this.embedFallback = true; // model not pulled yet
      }
    }
    if (!this.warned) {
      this.warned = true;
      logger.warn(
        `[ai] Ollama embed model "${env.OLLAMA_EMBED_MODEL || '(none)'}" unavailable; using fake embeddings. ` +
          'Run "ollama pull embeddinggemma" for real near-duplicate detection.',
      );
    }
    return {
      vectors: texts.map((t) => fakeEmbed(t, env.EMBEDDING_DIM)),
      usage: {
        model: this.modelFor('embed'),
        inputTokens: estimateTokens(...texts),
        outputTokens: 0,
        latencyMs: 0,
      },
    };
  }
}
