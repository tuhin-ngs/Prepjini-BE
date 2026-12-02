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

  // AI (owned by the AI developer; parsed here so the whole app shares one env loader)
  // ollama = dev-only local models (AI-plan §4 item 4b); refused in production below.
  AI_PROVIDER: z.enum(['gemini', 'fake', 'ollama']).default('fake'),
  GEMINI_API_KEY: z.string().optional(),
  GOOGLE_CLOUD_PROJECT: z.string().optional(),
  GOOGLE_CLOUD_LOCATION: z.string().optional(),
  GEMINI_GEN_MODEL: z.string().optional(),
  GEMINI_VERIFY_MODEL: z.string().optional(),
  GEMINI_EMBED_MODEL: z.string().optional(),
  EMBEDDING_DIM: z.coerce.number().int().default(768),
  MODEL_PRICING: z.string().default('{}'),
  AI_DAILY_BUDGET_USD: z.coerce.number().default(20),
  POOL_MULTIPLIER: z.coerce.number().default(2),
  MIN_BATCH: z.coerce.number().int().default(10),
  MAX_JOB_SIZE: z.coerce.number().int().default(50),
  SEED_TARGET: z.coerce.number().int().default(100),
  DEDUPE_SIMILARITY: z.coerce.number().default(0.92),
  VERIFY_MIN_CONFIDENCE: z.coerce.number().default(0.7),
  /** Optional cap on the verifier's thinking tokens (thinking is billed as output). */
  GEMINI_VERIFY_THINKING_BUDGET: z.preprocess(
    (v) => (v === '' || v === undefined ? undefined : v),
    z.coerce.number().int().min(0).optional(),
  ),
  /** Optional Slack incoming-webhook URL for the 80% AI budget alert (email is always sent). */
  AI_ALERT_SLACK_WEBHOOK: z.preprocess((v) => (v === '' ? undefined : v), z.url().optional()),
  /** true = verify authored questions inside the request instead of the queue (tests, local dev without a worker). */
  AI_VERIFY_INLINE: bool(false),
  // Ollama (dev only)
  OLLAMA_URL: z.string().default('http://localhost:11434'),
  OLLAMA_GEN_MODEL: z.string().default('gemma3:4b'),
  OLLAMA_VERIFY_MODEL: z.string().default('qwen3:4b'),
  /** Empty = fall back to the fake embedder (until `ollama pull embeddinggemma`). */
  OLLAMA_EMBED_MODEL: z.string().default('embeddinggemma'),
  OLLAMA_VERIFY_THINK: bool(false),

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
if (parsed.data.NODE_ENV === 'production' && parsed.data.AI_PROVIDER === 'ollama') {
  console.error('Invalid environment configuration:\n  - AI_PROVIDER: ollama is for local development only');
  process.exit(1);
}

/** Validated settings. Read config ONLY from here (never process.env). New vars: add to the schema above + .env.example. */
export const env = parsed.data;
export const isProd = env.NODE_ENV === 'production';
export const isTest = env.NODE_ENV === 'test';
export type Env = typeof env;
