import { env, pipelineLogEnabled } from '../../config/env';
import { pipelineLogger } from '../../config/pipelineLogger';
import { costUsdMicros, type AttemptRecord } from '../../ai';
import type { AiProvider } from '../../shared/enums';

/**
 * Human-readable trace of one worker pipeline run (a generation job or one question's
 * verification), printed to the worker console and logs/pipeline.log via pipelineLogger.
 *
 *   ════ header (title + timestamp + context) ════
 *   ──── Batch n ────
 *    [id] step lines, per-question lines, one line per AI call attempt
 *   ════ summary ════
 *
 * Every line carries a short id prefix so two jobs running at once stay readable.
 * Privacy: callers pass only a stem (cut short here), indexes and confidences; option text,
 * key text and rationales are never printed.
 * When GEN_PIPELINE_LOG is off every method is a no-op (check `enabled` before doing extra work).
 */

const WIDTH = 78;
const HEAVY = '═'.repeat(WIDTH);
/** Width the stem column is padded/cut to in per-question lines. */
const STEM_WIDTH = 50;
/** Heartbeat interval while waiting for a long AI call. */
const HEARTBEAT_MS = 10_000;

/** "2026-12-03 11:52:07 IST" (budget days and users are in India). */
export const istStamp = (d = new Date()) =>
  `${new Date(d.getTime() + 330 * 60_000).toISOString().replace('T', ' ').slice(0, 19)} IST`;
/** "11:52:07" in IST. */
const istTime = (d = new Date()) => istStamp(d).slice(11, 19);

/** 950 → "950ms", 41234 → "41.2s", 192000 → "3m12s". */
export const fmtMs = (ms: number) => {
  if (ms < 1000) return `${Math.round(ms)}ms`;
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)}s`;
  const m = Math.floor(ms / 60_000);
  return `${m}m${String(Math.round((ms % 60_000) / 1000)).padStart(2, '0')}s`;
};

/** Micro-USD → "$0.001234". */
export const fmtUsd = (micros: number) => `$${(micros / 1_000_000).toFixed(6)}`;

/** One-line, markdown-free stem, cut to `max` chars (with …) and padded to `max`. */
export const shortStem = (stem: string, max = STEM_WIDTH) => {
  const flat = stem
    .replace(/[*_`#>~]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  const cut = flat.length > max - 2 ? `${flat.slice(0, max - 3)}…` : flat;
  return `"${cut}"`.padEnd(max);
};

/** {a:1,b:2} → "a=1 b=2" ("none" when empty). */
export const fmtCounts = (c: Record<string, number>) =>
  Object.entries(c)
    .filter(([, v]) => v > 0)
    .map(([k, v]) => `${k}=${v}`)
    .join(' ') || 'none';

/** Configured model ids for a provider (for headers / the worker startup banner). */
export const describeModels = (provider: AiProvider) => {
  switch (provider) {
    case 'gemini':
      return {
        gen: env.GEMINI_GEN_MODEL ?? '(unset)',
        verify: env.GEMINI_VERIFY_MODEL ?? '(unset)',
        embed: env.GEMINI_EMBED_MODEL ?? '(unset)',
        where: env.GEMINI_API_KEY
          ? 'Gemini Developer API'
          : `Vertex AI ${env.GOOGLE_CLOUD_PROJECT ?? '(no project)'}/${env.GOOGLE_CLOUD_LOCATION ?? '-'}`,
      };
    case 'ollama':
      return {
        gen: env.OLLAMA_GEN_MODEL,
        verify: `${env.OLLAMA_VERIFY_MODEL}${env.OLLAMA_VERIFY_THINK ? ' (think)' : ''}`,
        embed: env.OLLAMA_EMBED_MODEL || '(fake fallback)',
        where:
          `${env.OLLAMA_URL}  (batch=${env.OLLAMA_BATCH_SIZE}, max tokens/question=${env.OLLAMA_TOKENS_PER_QUESTION}, num_ctx=${env.OLLAMA_NUM_CTX}, ` +
          `idle timeout=${fmtMs(env.OLLAMA_IDLE_TIMEOUT_MS)}, max/request=${fmtMs(env.OLLAMA_MAX_REQUEST_MS)})`,
      };
    case 'fake':
      return {
        gen: 'fake-generate',
        verify: 'fake-verify',
        embed: 'fake-embed',
        where: 'built-in fixtures (NOT real AI)',
      };
  }
};

/** What a verdict line needs (a subset of VerificationJson). */
export interface TraceVerdict {
  keyIndex: number;
  chosenIndex: number | null;
  confidence: number;
  issues: string[];
}

export interface PipelineTraceOptions {
  /** Override the on/off switch (tests). Default: GEN_PIPELINE_LOG. */
  enabled?: boolean;
  /** Override where text goes (tests). Default: pipelineLogger.info. */
  write?: (text: string) => void;
}

/** Create the trace for one run. `id` is the job / question id (its first 8 chars are the prefix). */
export const createPipelineTrace = (
  kind: 'generation' | 'verification',
  id: string,
  opts: PipelineTraceOptions = {},
) => {
  const enabled = opts.enabled ?? pipelineLogEnabled;
  const write = opts.write ?? ((t: string) => void pipelineLogger.info(t));
  const tag = `[${id.slice(0, 8)}]`;
  const runStart = Date.now();
  let batchStart = runStart;

  const out = (text: string) => {
    if (enabled) write(text);
  };
  const line = (msg: string) => out(` ${tag} ${msg}`);

  return {
    enabled,
    /** ms since the trace was created. */
    elapsed: () => Date.now() - runStart,

    /** Main boxed header: "<KIND> PIPELINE  <id8>  ·  <timestamp>" + context lines. */
    header(lines: string[]) {
      const title = `${kind.toUpperCase()} PIPELINE  ${kind === 'generation' ? 'job' : 'question'} ${id.slice(0, 8)}  ·  ${istStamp()}`;
      out(['', HEAVY, ` ${title}`, ...lines.map((l) => ` ${l}`), HEAVY].join('\n'));
    },

    /** Separator for a new batch. */
    batchStart(n: number, want: number, accepted: number, target: number) {
      batchStart = Date.now();
      const label = `──── ${tag} Batch ${n}  (want ${want}, accepted ${accepted}/${target}) `;
      out(`${label}${'─'.repeat(Math.max(4, WIDTH - label.length - 9))} ${istTime()}`);
    },

    /** Batch result line. */
    batchEnd(msg: string) {
      line(`batch done in ${fmtMs(Date.now() - batchStart)}  | ${msg}`);
    },

    /** A pipeline step summary: "static     → 9 passed, 1 rejected". */
    step(name: string, msg: string) {
      line(`${name.padEnd(10)} → ${msg}`);
    },

    /** One question's progress through the checks. */
    question(label: string, stem: string, msg: string) {
      line(` ${label.padEnd(6)} ${shortStem(stem)} ${msg}`);
    },

    /** One question's verification verdict. */
    verdict(label: string, stem: string, v: TraceVerdict, status: string) {
      const icon = status === 'auto_verified' ? '✓' : '⚑';
      const ans = v.chosenIndex === null ? '-' : String(v.chosenIndex);
      const issues = v.issues.length ? `  issues=${v.issues.join(',')}` : '';
      line(
        ` ${icon} ${label.padEnd(6)} ${shortStem(stem)} key=${v.keyIndex} ans=${ans} conf=${v.confidence.toFixed(2)} ${status}${issues}`,
      );
    },

    /** One AI call attempt (from the ledger observer). Failed attempts are retried or end the step. */
    ai(a: AttemptRecord) {
      const tokens =
        a.purpose === 'embed' ? `in=${a.inputTokens}` : `in=${a.inputTokens} out=${a.outputTokens}`;
      const cost = fmtUsd(costUsdMicros(a.model, a.inputTokens, a.outputTokens));
      line(
        `ai  ${a.purpose.padEnd(8)} ${a.provider}/${a.model}  ${tokens}  ${fmtMs(a.latencyMs)}  ${cost}  ${a.success ? 'ok' : '✗ FAILED'}`,
      );
    },

    /** Live progress of a streaming generate call: "writing… 640 tokens, 6.1 tok/s, 1m45s". */
    progress(tokens: number, thinkingTokens: number, elapsedMs: number) {
      const rate = elapsedMs > 0 ? ((tokens + thinkingTokens) / (elapsedMs / 1000)).toFixed(1) : '0';
      const think = thinkingTokens ? ` (+${thinkingTokens} thinking)` : '';
      line(`… writing  ${tokens} tokens${think}, ${rate} tok/s, ${fmtMs(elapsedMs)}`);
    },

    /** Notable event: pause, cancel, saturation, blocked batch, recovery, errors. */
    event(icon: string, msg: string) {
      line(`${icon} ${msg}`);
    },

    /**
     * Print "… waiting for <what> Ns" every 10s until the returned stop() is called.
     * Use around long AI calls (a local model can take minutes per batch).
     */
    waiting(what: string) {
      if (!enabled) return () => {};
      const t0 = Date.now();
      const timer = setInterval(() => line(`… waiting for ${what} ${fmtMs(Date.now() - t0)}`), HEARTBEAT_MS);
      timer.unref?.();
      return () => clearInterval(timer);
    },

    /** Final boxed summary. */
    summary(outcome: string, lines: string[]) {
      out(
        [
          HEAVY,
          ` SUMMARY ${kind} ${id.slice(0, 8)}  outcome=${outcome}  duration ${fmtMs(Date.now() - runStart)}  ·  ${istStamp()}`,
          ...lines.map((l) => ` ${l}`),
          HEAVY,
          '',
        ].join('\n'),
      );
    },
  };
};

export type PipelineTrace = ReturnType<typeof createPipelineTrace>;
