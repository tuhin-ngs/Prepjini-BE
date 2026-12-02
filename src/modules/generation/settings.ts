import { env } from '../../config/env';
import { getOrSetJson, invalidate } from '../../shared/cache';
import { z } from '../../shared/zod';
import { DEFAULT_BANNED_PHRASES } from './staticChecks';
import { AppSetting } from './models/appSetting.model';

/**
 * Runtime AI settings (spec §6.4, §6.8, §19, US-2.6, US-10.1): env gives the defaults,
 * app_settings rows override them. Cached in Redis for ≤ 60 s, so a change made in the admin
 * console takes effect within a minute on every API and worker process.
 *
 * Callers: service.ts (planning, usage report, GET/PUT /admin/settings), budget.ts (via the
 * settings object it is given) and the worker processors (dedupe, verify confidence, banned phrases).
 */

/**
 * Every setting with its allowed range. Used to validate PUT /admin/settings and to check each
 * stored app_settings value before it is used (see mergeSettings).
 */
export const AiSettingsSchema = z
  .object({
    /** Platform-wide AI spend cap per IST day, in US dollars (0–100,000). Env: AI_DAILY_BUDGET_USD. */
    aiDailyBudgetUsd: z.number().min(0).max(100_000),
    /** Default max questions a teacher may request per IST day (sum of job targets). Default 200. */
    teacherDailyQuota: z.number().int().min(0).max(10_000),
    /** userId → personal daily quota (overrides teacherDailyQuota). */
    quotaOverrides: z.record(z.uuid(), z.number().int().min(0).max(10_000)),
    /** Max queued/running/paused jobs one teacher may have at once (1–50). Default 3. */
    teacherConcurrentJobs: z.number().int().min(1).max(50),
    /** POOL_MULTIPLIER: random_per_student papers need count × this in the bank (1–10). */
    poolMultiplier: z.number().min(1).max(10),
    /** MIN_BATCH: the shortfall is rounded up to a multiple of this (1–100). */
    minBatch: z.number().int().min(1).max(100),
    /** MAX_JOB_SIZE: most questions one on-demand job may target (1–500). */
    maxJobSize: z.number().int().min(1).max(500),
    /** SEED_TARGET: wanted number of questions per bucket for seeding/bucket health (1–1000). */
    seedTarget: z.number().int().min(1).max(1000),
    /** DEDUPE_SIMILARITY: cosine similarity at or above which two questions count as near-duplicates (0.5–1). */
    dedupeSimilarity: z.number().min(0.5).max(1),
    /** VERIFY_MIN_CONFIDENCE: verifier confidence needed for auto_verified (0–1). */
    verifyMinConfidence: z.number().min(0).max(1),
    /** Phrases not allowed in options (max 500 phrases, each 1–100 chars after trimming). */
    bannedPhrases: z.array(z.string().trim().min(1).max(100)).max(500),
  })
  .openapi('AiSettings');
export type AiSettings = z.infer<typeof AiSettingsSchema>;

/** PUT body: any subset of the settings. Keys left out keep their current value. */
export const AiSettingsPatch = AiSettingsSchema.partial().openapi('AiSettingsPatch');
export type AiSettingsPatch = z.infer<typeof AiSettingsPatch>;

/** Seed jobs may produce up to this many questions (spec §6.4). Fixed, not an admin setting. */
export const SEED_MAX_JOB_SIZE = 200;

/**
 * The settings used when app_settings has no row for a key: values from env (src/config/env.ts),
 * or fixed defaults from the spec (quota 200, 3 concurrent jobs, no overrides, the built-in
 * banned-phrase list). Returns a fresh object each call, so callers may modify it safely.
 */
export const defaultSettings = (): AiSettings => ({
  aiDailyBudgetUsd: env.AI_DAILY_BUDGET_USD,
  teacherDailyQuota: 200,
  quotaOverrides: {},
  teacherConcurrentJobs: 3,
  poolMultiplier: env.POOL_MULTIPLIER,
  minBatch: env.MIN_BATCH,
  maxJobSize: env.MAX_JOB_SIZE,
  seedTarget: env.SEED_TARGET,
  dedupeSimilarity: env.DEDUPE_SIMILARITY,
  verifyMinConfidence: env.VERIFY_MIN_CONFIDENCE,
  bannedPhrases: [...DEFAULT_BANNED_PHRASES],
});

/** Redis key of the cached effective settings. */
const CACHE_KEY = 'ai:settings';
/** Cache lifetime in seconds: settings changes reach every process within a minute. */
const CACHE_TTL_SEC = 60;
/** Names of all known settings; app_settings rows with other keys are ignored. */
const KEYS = Object.keys(AiSettingsSchema.shape) as (keyof AiSettings)[];

/**
 * Merge stored rows over the defaults; a stored value that fails validation is ignored.
 *
 * @param rows app_settings rows `{ key, value }`.
 * @returns A complete AiSettings object.
 *
 * Steps:
 * 1. Start from defaultSettings().
 * 2. For each row: skip unknown keys (e.g. an old setting that was removed).
 * 3. Validate the value with that key's own zod rule.
 * 4. Valid → it replaces the default. Invalid (bad type, out of range, hand-edited DB row) →
 *    ignored, so the default stays. One bad row can never break generation for everyone.
 */
export const mergeSettings = (rows: { key: string; value: unknown }[]): AiSettings => {
  const out = defaultSettings();
  for (const { key, value } of rows) {
    if (!KEYS.includes(key as keyof AiSettings)) continue;
    const field = AiSettingsSchema.shape[key as keyof AiSettings];
    const parsed = field.safeParse(value);
    if (parsed.success) (out as Record<string, unknown>)[key] = parsed.data;
  }
  return out;
};

/**
 * The effective settings (app_settings over env), cached ≤ 60 s.
 * On a cache miss it reads all app_settings rows and merges them (mergeSettings).
 * If Redis fails, the shared cache helper falls back to loading from the DB.
 */
export const getSettings = (): Promise<AiSettings> =>
  getOrSetJson(CACHE_KEY, CACHE_TTL_SEC, async () =>
    mergeSettings(await AppSetting.findAll({ attributes: ['key', 'value'], raw: true })),
  );

/**
 * Upsert the given keys (caller audits). Returns the new effective settings.
 *
 * @param patch     Already-validated subset of settings (AiSettingsPatch).
 * @param updatedBy User id of the admin making the change (stored on each row).
 *
 * Steps: write one app_settings row per key given (undefined keys are skipped), delete the
 * shared Redis cache entry so the next getSettings() call (in any process) reloads from the DB,
 * then read back and merge all rows. If the delete fails, the 60 s TTL still limits staleness.
 */
export const saveSettings = async (patch: AiSettingsPatch, updatedBy: string): Promise<AiSettings> => {
  for (const key of Object.keys(patch) as (keyof AiSettings)[]) {
    if (patch[key] === undefined) continue;
    await AppSetting.upsert({ key, value: patch[key], updatedBy, updatedAt: new Date() });
  }
  await invalidate(CACHE_KEY);
  return mergeSettings(await AppSetting.findAll({ attributes: ['key', 'value'], raw: true }));
};

/**
 * This user's daily generated-question quota.
 * If an admin set a personal override for this user (quotaOverrides[userId]), that wins — even
 * when it is 0 (which blocks the teacher). Otherwise the default teacherDailyQuota applies.
 * Because `??` is used (not `||`), an override of 0 is respected.
 */
export const quotaFor = (s: AiSettings, userId: string) => s.quotaOverrides[userId] ?? s.teacherDailyQuota;
