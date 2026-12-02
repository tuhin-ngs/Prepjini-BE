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
 */
const TIMEOUT_MS = 180_000; // CPU inference is slow

interface ChatResponse {
  message?: { content?: string };
  prompt_eval_count?: number;
  eval_count?: number;
}
interface EmbedResponse {
  embeddings?: number[][];
  prompt_eval_count?: number;
}

export class OllamaGenerator extends BaseGenerator {
  readonly provider = 'ollama' as const;
  private embedFallback = !env.OLLAMA_EMBED_MODEL;
  private warned = false;

  constructor(observer?: AttemptObserver, retry?: RetryOptions) {
    super(observer, retry);
  }

  modelFor(purpose: AiPurpose) {
    if (purpose === 'generate') return env.OLLAMA_GEN_MODEL;
    if (purpose === 'verify') return env.OLLAMA_VERIFY_MODEL;
    return this.embedFallback ? 'fake-embed (ollama fallback)' : env.OLLAMA_EMBED_MODEL;
  }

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

  protected callVerify(_q: VerifyInput, prompt: string): Promise<RawResult> {
    return this.chat('verify', [{ role: 'user', content: prompt }], verificationJsonSchema);
  }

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
