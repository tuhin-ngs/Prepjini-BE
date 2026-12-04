import { env } from '../config/env';
import { logger } from '../config/logger';
import type { AiPurpose } from '../shared/enums';
import { BaseGenerator, estimateTokens, type RawResult } from './base';
import { fakeEmbed } from './embedding';
import { AiError, kindForStatus } from './errors';
import type { RetryOptions } from './retry';
import { generationJsonSchema, verificationJsonSchema } from './schemas';
import type { AttemptObserver, GenerationProgress, GenerationSpec, VerifyInput } from './types';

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
/** How often (at most) onProgress is called while a reply streams in. */
const PROGRESS_EVERY_MS = 10_000;
/** Ollama keeps the model in memory this long after a call, so batches don't reload it. */
const KEEP_ALIVE = '30m';
/**
 * Transient retries for Ollama calls. Local: a timeout means the machine is too slow/busy, and
 * repeating the identical request rarely helps, so retry once (BullMQ still retries the job).
 */
const OLLAMA_TRANSIENT_RETRIES = 1;

/** One line of Ollama's streamed /api/chat response (NDJSON); the last one has done=true + counts. */
interface ChatChunk {
  /** A piece of the reply (`content`) and/or of the hidden reasoning (`thinking`). */
  message?: { content?: string; thinking?: string };
  /** true on the final line. */
  done?: boolean;
  /** Why the reply ended (final line): 'stop' = finished, 'length' = hit num_predict. */
  done_reason?: string;
  /** Prompt (input) token count (final line). */
  prompt_eval_count?: number;
  /** Generated (output) token count (final line). */
  eval_count?: number;
  /** Error reported by Ollama in the middle of a stream. */
  error?: string;
}

/** Why a streamed request was aborted by us. */
type AbortReason = 'idle' | 'max';

/** A tick gap longer than this means the process was suspended (laptop sleep, debugger, freeze). */
const SUSPEND_GAP_MS = 10_000;

/**
 * Sleep-aware request timer. Ticks every second (faster for tiny test timeouts) and calls
 * `onAbort` when:
 * - 'idle': no `touch()` for `idleMs` of AWAKE time;
 * - 'max':  the request has been running for `maxMs` of AWAKE time.
 * When two ticks are more than SUSPEND_GAP_MS apart, the process was suspended (e.g. the
 * laptop slept; Ollama was frozen too): that gap is not counted and the idle window restarts,
 * so a reply that resumes after wake is not thrown away.
 */
export const createWatchdog = (opts: {
  idleMs: number;
  maxMs: number;
  onAbort: (reason: AbortReason) => void;
}) => {
  const tickMs = Math.min(1000, Math.max(10, Math.floor(opts.idleMs / 5)));
  let lastTick = Date.now();
  let lastData = lastTick;
  let awakeMs = 0;
  let suspendedMs = 0;
  const timer = setInterval(() => {
    const now = Date.now();
    const gap = now - lastTick;
    lastTick = now;
    if (gap > SUSPEND_GAP_MS) {
      suspendedMs += gap;
      lastData = now; // restart the idle window after a suspend
      return;
    }
    awakeMs += gap;
    if (now - lastData > opts.idleMs) {
      clearInterval(timer);
      opts.onAbort('idle');
    } else if (awakeMs > opts.maxMs) {
      clearInterval(timer);
      opts.onAbort('max');
    }
  }, tickMs);
  timer.unref?.();
  return {
    /** Data arrived: restart the idle window. */
    touch: () => {
      lastData = Date.now();
    },
    /** Stop the timer (request finished or failed). */
    stop: () => clearInterval(timer),
    /** Total time spent suspended so far (for logs). */
    suspendedMs: () => suspendedMs,
  };
};

/**
 * Turn a fetch / stream failure into an AiError with an honest message.
 * - we aborted (idle / max timer) → transient "stopped responding" / "took longer than";
 * - anything else before a response (ECONNREFUSED, DNS) → transient "not reachable";
 * - anything else while reading → transient "connection lost".
 */
const streamError = (err: unknown, reason: AbortReason | null, phase: 'connect' | 'read') => {
  if (reason === 'idle')
    return new AiError(
      'transient',
      `Ollama sent nothing for ${Math.round(env.OLLAMA_IDLE_TIMEOUT_MS / 1000)}s (model stuck, still loading, or the machine is overloaded)`,
    );
  if (reason === 'max')
    return new AiError(
      'transient',
      `Ollama took longer than ${Math.round(env.OLLAMA_MAX_REQUEST_MS / 60_000)} min for one request (OLLAMA_MAX_REQUEST_MS); try a smaller OLLAMA_BATCH_SIZE`,
    );
  if (err instanceof AiError) return err;
  const e = err as Error & { cause?: { code?: string } };
  const why = e.cause?.code ?? e.name;
  return phase === 'connect'
    ? new AiError(
        'transient',
        `Ollama is not reachable at ${env.OLLAMA_URL} (${why}); is "ollama serve" running?`,
      )
    : new AiError('transient', `Connection to Ollama was lost mid-reply (${why})`);
};

/**
 * Read an NDJSON body line by line. `onLine` gets each parsed line; `onData` runs on every
 * received chunk (used to reset the idle timer).
 */
export const readNdjson = async (
  body: ReadableStream<Uint8Array>,
  onLine: (chunk: ChatChunk) => void,
  onData: () => void = () => {},
) => {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buf = '';
  const flush = (line: string) => {
    const t = line.trim();
    if (!t) return;
    let parsed: ChatChunk;
    try {
      parsed = JSON.parse(t) as ChatChunk;
    } catch {
      throw new AiError('transient', `Ollama sent an unreadable stream line: ${t.slice(0, 80)}`);
    }
    onLine(parsed);
  };
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    onData();
    buf += decoder.decode(value, { stream: true });
    let nl: number;
    while ((nl = buf.indexOf('\n')) >= 0) {
      flush(buf.slice(0, nl));
      buf = buf.slice(nl + 1);
    }
  }
  flush(buf + decoder.decode());
};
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
    super(observer, { transientRetries: OLLAMA_TRANSIENT_RETRIES, ...retry });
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
   * POST JSON to the Ollama server, guarded by a sleep-aware watchdog (createWatchdog):
   * - idle: aborts when nothing has arrived for OLLAMA_IDLE_TIMEOUT_MS (reset by `touch()`);
   * - max:  aborts after OLLAMA_MAX_REQUEST_MS no matter what.
   * Time the laptop spends asleep counts for neither.
   * Returns the response plus `touch` / `reason` / `done` helpers for the caller's read loop.
   * Errors are mapped to AiError:
   * - not reachable / our timers → 'transient' (see streamError);
   * - 404 → 'fatal' with a hint to `ollama pull` the model (callEmbed uses this status to
   *   switch to the fallback);
   * - any other non-2xx → kind by status (5xx/429 transient, other 4xx fatal).
   * Only the first 200 characters of the error body are kept, to keep logs short.
   */
  private async open(path: string, body: unknown) {
    const ctrl = new AbortController();
    let reason: AbortReason | null = null;
    const abort = (r: AbortReason) => {
      reason = r;
      ctrl.abort();
    };
    const dog = createWatchdog({
      idleMs: env.OLLAMA_IDLE_TIMEOUT_MS,
      maxMs: env.OLLAMA_MAX_REQUEST_MS,
      onAbort: abort,
    });
    const touch = dog.touch;
    const done = dog.stop;
    let res: Response;
    try {
      res = await fetch(`${env.OLLAMA_URL}${path}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
        signal: ctrl.signal,
      });
    } catch (err) {
      done();
      throw streamError(err, reason, 'connect');
    }
    touch(); // headers arrived
    if (!res.ok) {
      const detail = (await res.text().catch(() => '')).slice(0, 200);
      done();
      if (res.status === 404)
        throw new AiError('fatal', `Ollama model not found (run "ollama pull …"): ${detail}`, 404);
      throw new AiError(kindForStatus(res.status), `Ollama error ${res.status}: ${detail}`, res.status);
    }
    return { res, touch, done, reason: () => reason };
  }

  /** Non-streaming POST (embeddings): same timers, whole JSON body. */
  private async post<T>(path: string, body: unknown): Promise<T> {
    const r = await this.open(path, body);
    try {
      return (await r.res.json()) as T;
    } catch (err) {
      throw streamError(err, r.reason(), 'read');
    } finally {
      r.done();
    }
  }

  /**
   * One STREAMED chat request, shared by generate and verify.
   * Streaming lets a slow CPU take as long as it needs: we only give up when Ollama goes silent
   * for OLLAMA_IDLE_TIMEOUT_MS (or the OLLAMA_MAX_REQUEST_MS cap), and `onProgress` can show
   * live token counts.
   * - `format`: the JSON Schema; Ollama uses it to force the reply into that shape.
   * - temperature 0.7 for generate (variety), 0 for verify (consistent answers).
   * - `think`: generate never thinks (not needed to write, and it costs minutes on CPU); verify
   *   follows OLLAMA_VERIFY_THINK. Models without a thinking mode ignore think=false.
   * - num_ctx: OLLAMA_NUM_CTX, so prompt + a full batch fit (Ollama's CPU default is 4096).
   * - num_predict (`maxTokens`, generate only): reply-length cap, so a rambling model stops early.
   *   A reply cut off by it is unfinished JSON → a 'schema' error (retried with a fresh try).
   * - keep_alive: keep the model loaded between batches.
   * Returns the joined reply text plus usage from Ollama's final counts (0 if missing).
   */
  private async chat(
    purpose: 'generate' | 'verify',
    messages: { role: string; content: string }[],
    format: unknown,
    onProgress?: (p: GenerationProgress) => void,
    maxTokens?: number,
  ) {
    const model = this.modelFor(purpose);
    const started = Date.now();
    const r = await this.open('/api/chat', {
      model,
      messages,
      format,
      stream: true,
      keep_alive: KEEP_ALIVE,
      think: purpose === 'verify' ? env.OLLAMA_VERIFY_THINK : false,
      options: {
        temperature: purpose === 'generate' ? 0.7 : 0,
        num_ctx: env.OLLAMA_NUM_CTX,
        ...(maxTokens ? { num_predict: maxTokens } : {}),
      },
    });
    let text = '';
    let tokens = 0;
    let thinkingTokens = 0;
    let final: ChatChunk = {};
    let lastProgress = started;
    try {
      if (!r.res.body) throw new AiError('transient', 'Ollama returned an empty response');
      await readNdjson(
        r.res.body,
        (chunk) => {
          if (chunk.error) throw new AiError('transient', `Ollama error: ${chunk.error.slice(0, 200)}`);
          if (chunk.message?.content) {
            text += chunk.message.content;
            tokens++;
          }
          if (chunk.message?.thinking) thinkingTokens++;
          if (chunk.done) final = chunk;
          const now = Date.now();
          if (onProgress && now - lastProgress >= PROGRESS_EVERY_MS) {
            lastProgress = now;
            onProgress({ tokens, thinkingTokens, elapsedMs: now - started });
          }
        },
        r.touch,
      );
    } catch (err) {
      throw streamError(err, r.reason(), 'read');
    } finally {
      r.done();
    }
    if (!final.done) throw new AiError('transient', 'Ollama stream ended before the reply was complete');
    if (final.done_reason === 'length') {
      throw new AiError(
        'schema',
        `Ollama reply cut off at ${final.eval_count ?? tokens} tokens (num_predict=${maxTokens}); the model ` +
          'was rambling or repeating. Retrying; raise OLLAMA_TOKENS_PER_QUESTION if this keeps happening',
      );
    }
    return {
      text,
      usage: {
        model,
        inputTokens: final.prompt_eval_count ?? 0,
        outputTokens: final.eval_count ?? tokens + thinkingTokens,
        latencyMs: Date.now() - started,
      },
    };
  }

  /**
   * Generation: system + user messages, reply forced to the generation schema; live progress.
   * Reply cap = count × OLLAMA_TOKENS_PER_QUESTION + 300 (JSON wrapper and slack).
   */
  protected callGenerate(spec: GenerationSpec, system: string, user: string): Promise<RawResult> {
    return this.chat(
      'generate',
      [
        { role: 'system', content: system },
        { role: 'user', content: user },
      ],
      generationJsonSchema,
      spec.onProgress,
      spec.count * env.OLLAMA_TOKENS_PER_QUESTION + 300,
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
