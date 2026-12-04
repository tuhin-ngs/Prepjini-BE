import path from 'path';
import dotenv from 'dotenv';
import { z } from 'zod';

// Load .env (or .env.test when NODE_ENV=test). Real environment variables always win.
dotenv.config({
  path: path.resolve(process.cwd(), process.env.NODE_ENV === 'test' ? '.env.test' : '.env'),
  quiet: true,
});

const bool = (def: boolean) =>
  z
    .enum(['true', 'false', '1', '0'])
    .default(def ? 'true' : 'false')
    .transform((v) => v === 'true' || v === '1');

const csv = z
  .string()
  .default('')
  .transform((v) =>
    v
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean),
  );

const schema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'staging', 'production']).default('development'),
  PORT: z.coerce.number().int().default(4000),
  LOG_LEVEL: z.enum(['error', 'warn', 'info', 'http', 'debug']).default('info'),
  FE_ORIGINS: csv, // comma separated, e.g. http://localhost:3000
  TRUST_PROXY: bool(false),

  // PostgreSQL
  DB_HOST: z.string().default('localhost'),
  DB_PORT: z.coerce.number().int().default(5432),
  DB_NAME: z.string().min(1),
  DB_USER: z.string().min(1),
  DB_PASSWORD: z.string().default(''),
  DB_SSL: bool(false),
  DB_LOGGING: bool(false),
  DB_POOL_MAX: z.coerce.number().int().default(20),
  // LearnJini-style schema management. Keep false in production (apply SQL manually).
  DB_SYNC: bool(true),

  // Redis
  REDIS_HOST: z.string().default('localhost'),
  REDIS_PORT: z.coerce.number().int().default(6379),
  REDIS_PASSWORD: z.string().optional(),
  REDIS_DB: z.coerce.number().int().default(0),
  REDIS_KEY_PREFIX: z.string().default('prepjini:'),

  // Auth
  JWT_SECRET: z.string().min(32, 'JWT_SECRET must be at least 32 characters'),
  JWT_EXPIRES_IN: z.string().default('7d'),
  AUTH_COOKIE_NAME: z.string().default('jwt'),
  AUTH_COOKIE_MAX_AGE_MS: z.coerce
    .number()
    .int()
    .default(7 * 24 * 60 * 60 * 1000),
  AUTH_COOKIE_SECURE: bool(false),
  PASSWORD_RESET_TTL_SEC: z.coerce
    .number()
    .int()
    .default(30 * 60),
  FE_RESET_PASSWORD_URL: z.string().default('http://localhost:3000/reset-password'),

  // Seed super admin
  SUPER_ADMIN_EMAIL: z.email().optional(),
  SUPER_ADMIN_PASSWORD: z.string().min(8).optional(),
  SUPER_ADMIN_NAME: z.string().default('Super Admin'),

  // Swagger
  API_DOCS_ENABLED: bool(true),

  // ================================================================= AI (spec §19, AI-plan)
  // Owned by the AI developer; parsed here so the whole app shares one env loader.
  // Full explanation of every key, all possible values and their effect: .env.example
  // and docs/AI-setup-guide.md. Values in app_settings (admin console) override the
  // budget/pool/threshold keys below at runtime (src/modules/generation/settings.ts).

  /**
   * Which AI answers generate/verify/embed calls (src/ai/index.ts):
   * - 'fake'   (default): built-in deterministic fixtures. Free, instant, offline. Tests and CI.
   * - 'ollama': local models through Ollama. Free but slow; DEV ONLY (refused in production below).
   * - 'gemini': real Google Gemini. Paid; needs GEMINI_API_KEY (or GOOGLE_CLOUD_PROJECT) + model ids.
   */
  AI_PROVIDER: z.enum(['gemini', 'fake', 'ollama']).default('fake'),
  /** Gemini Developer API key (paid tier). Set = use the Developer API. Empty = try Vertex AI. Secret: never log or commit. */
  GEMINI_API_KEY: z.string().optional(),
  /** Google Cloud project for Vertex AI (production). Used only when GEMINI_API_KEY is empty. */
  GOOGLE_CLOUD_PROJECT: z.string().optional(),
  /** Vertex AI region, e.g. asia-south1 (Mumbai). Used only with GOOGLE_CLOUD_PROJECT. */
  GOOGLE_CLOUD_LOCATION: z.string().optional(),
  /** Writer model id (Flash tier): writes the questions. Required when AI_PROVIDER=gemini. */
  GEMINI_GEN_MODEL: z.string().optional(),
  /** Checker model id (Pro/reasoning tier): solves each question without the key. Required for gemini. */
  GEMINI_VERIFY_MODEL: z.string().optional(),
  /** Embedding model id: text → EMBEDDING_DIM numbers (dedupe, similar questions). Required for gemini. */
  GEMINI_EMBED_MODEL: z.string().optional(),
  /** Numbers per embedding. MUST equal the DB column vector(768); changing it needs a re-embed of every question. */
  EMBEDDING_DIM: z.coerce.number().int().default(768),
  /** JSON price list {"<model>": {"input": USD per 1M tokens, "output": USD per 1M tokens}}. '{}' = all costs recorded as 0 (budget cap cannot work). */
  MODEL_PRICING: z.string().default('{}'),
  /** Platform-wide AI spend cap per IST day (USD). 80% → alert email; 100% → new jobs refused (402), running jobs pause until midnight IST. */
  AI_DAILY_BUDGET_USD: z.coerce.number().default(20),
  /** Random-per-student papers need count × this many published questions in the bank (spec §6.4). */
  POOL_MULTIPLIER: z.coerce.number().default(2),
  /** A shortfall is rounded up to a multiple of this, so the bank grows in useful chunks (26 → 30). */
  MIN_BATCH: z.coerce.number().int().default(10),
  /** Max questions one on-demand job may add (seed jobs: up to 200). */
  MAX_JOB_SIZE: z.coerce.number().int().default(50),
  /** Default target bucket size for admin seed jobs, and the "target" shown in bucket health. */
  SEED_TARGET: z.coerce.number().int().default(100),
  /** Cosine similarity (0–1) at or above which a new question is a near-duplicate and is dropped. */
  DEDUPE_SIMILARITY: z.coerce.number().default(0.92),
  /** The checker must agree with the key AND be at least this sure (0–1) for auto_verified; else needs_review. */
  VERIFY_MIN_CONFIDENCE: z.coerce.number().default(0.7),
  /**
   * Optional cap on the checker's "thinking" tokens (billed as output). Empty = no cap (model
   * decides). 0 = thinking off (cheapest, less accurate on maths). Bigger = more careful, costlier.
   * Empty string is treated as "not set" (the preprocess step), so `GEMINI_VERIFY_THINKING_BUDGET=` is valid.
   */
  GEMINI_VERIFY_THINKING_BUDGET: z.preprocess(
    (v) => (v === '' || v === undefined ? undefined : v),
    z.coerce.number().int().min(0).optional(),
  ),
  /** Optional Slack incoming-webhook URL for the 80% AI budget alert (email is always sent). Empty = no Slack. */
  AI_ALERT_SLACK_WEBHOOK: z.preprocess((v) => (v === '' ? undefined : v), z.url().optional()),
  /**
   * How teacher-authored questions get verified:
   * - false (default): queued; the worker (`npm run worker`) verifies them. Fast saves; the question
   *   stays `generated` until the worker runs.
   * - true: verified inside the save request. No worker needed, but saves wait for the AI call.
   *   Used by the integration tests and handy for local dev without a worker.
   */
  AI_VERIFY_INLINE: bool(false),

  // ---------------- Ollama (only used when AI_PROVIDER=ollama; local development only)
  /** Where Ollama listens (its default port is 11434). */
  OLLAMA_URL: z.string().default('http://localhost:11434'),
  /** Local writer model (must be pulled: `ollama pull gemma3:4b`). */
  OLLAMA_GEN_MODEL: z.string().default('gemma3:4b'),
  /** Local checker model (`ollama pull qwen3:4b`). A different family from the writer = a more independent check. */
  OLLAMA_VERIFY_MODEL: z.string().default('qwen3:4b'),
  /** Local embedding model (768 dims). Empty, or not pulled yet = fall back to the fake embedder (with a warning). */
  OLLAMA_EMBED_MODEL: z.string().default('embeddinggemma'),
  /** true = qwen3 "thinks" before answering (slower on CPU, checks better); false (default) = faster. */
  OLLAMA_VERIFY_THINK: bool(false),
  /**
   * Replies are streamed; a request fails only when Ollama sends NOTHING for this long (ms).
   * Covers model load + prompt reading on a slow CPU. A slow-but-working model never times out.
   */
  OLLAMA_IDLE_TIMEOUT_MS: z.coerce.number().int().min(5_000).default(120_000),
  /** Hard cap for one request (ms), even while tokens keep coming. Default 30 minutes. */
  OLLAMA_MAX_REQUEST_MS: z.coerce.number().int().min(10_000).default(1_800_000),
  /** Context window (prompt + reply tokens) asked from Ollama. Its own default on CPU is 4096. */
  OLLAMA_NUM_CTX: z.coerce.number().int().min(2048).default(8192),
  /** Questions per generate call with Ollama (1–10). Smaller = each call finishes sooner on CPU. */
  OLLAMA_BATCH_SIZE: z.coerce.number().int().min(1).max(10).default(3),
  /**
   * Reply-length cap for one Ollama generate call, per question asked (Ollama `num_predict` =
   * count × this + 300). A normal question with options and rationales is ~350–500 tokens; a model
   * that starts rambling or repeating is cut off here instead of running to OLLAMA_MAX_REQUEST_MS.
   * The cut-off reply counts as a bad-shape (schema) error and is retried.
   */
  OLLAMA_TOKENS_PER_QUESTION: z.coerce.number().int().min(200).default(600),
  /**
   * Windows only: stop the laptop from idle-sleeping while the worker runs AI jobs
   * (src/shared/keepAwake.ts). Empty = on when AI_PROVIDER=ollama outside production.
   */
  WORKER_KEEP_AWAKE: z.preprocess(
    (v) => (v === '' ? undefined : v),
    z
      .enum(['true', 'false', '1', '0'])
      .optional()
      .transform((v) => (v === undefined ? undefined : v === 'true' || v === '1')),
  ),

  /**
   * Human-readable pipeline trace of generation/verification jobs in the worker console and
   * logs/pipeline.log (src/modules/generation/pipelineLog.ts). Empty = on in development,
   * off everywhere else. Always off in test.
   */
  GEN_PIPELINE_LOG: z.preprocess(
    (v) => (v === '' ? undefined : v),
    z
      .enum(['true', 'false', '1', '0'])
      .optional()
      .transform((v) => (v === undefined ? undefined : v === 'true' || v === '1')),
  ),

  // Later sprints
  ATTEMPT_SEED_SECRET: z.string().optional(),
  AUTOSAVE_FLUSH_MS: z.coerce.number().int().default(5000),
  SUBMIT_GRACE_MS: z.coerce.number().int().default(10000),
});

const parsed = schema.safeParse(process.env);
if (!parsed.success) {
  // Logger depends on env, so use console here. Never print values, only which keys are wrong.
  console.error('Invalid environment configuration:');
  for (const issue of parsed.error.issues) console.error(`  - ${issue.path.join('.')}: ${issue.message}`);
  process.exit(1);
}
// Safety net (AI-plan §4 item 4b): local Ollama models are never allowed to write questions for
// real users. Production must use gemini (or fake, which only makes sense in tests).
if (parsed.data.NODE_ENV === 'production' && parsed.data.AI_PROVIDER === 'ollama') {
  console.error('Invalid environment configuration:\n  - AI_PROVIDER: ollama is for local development only');
  process.exit(1);
}

/** Validated settings. Read config ONLY from here (never process.env). New vars: add to the schema above + .env.example. */
export const env = parsed.data;
export const isProd = env.NODE_ENV === 'production';
export const isTest = env.NODE_ENV === 'test';
/** Keep Windows awake during AI jobs? (WORKER_KEEP_AWAKE; never in test or off Windows). */
export const keepAwakeEnabled =
  !isTest &&
  process.platform === 'win32' &&
  (env.WORKER_KEEP_AWAKE ?? (env.AI_PROVIDER === 'ollama' && !isProd));
/** Worker pipeline trace on? (GEN_PIPELINE_LOG, default: development only; never in test). */
export const pipelineLogEnabled = !isTest && (env.GEN_PIPELINE_LOG ?? env.NODE_ENV === 'development');
export type Env = typeof env;
