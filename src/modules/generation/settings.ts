import { env } from '../../config/env';
import { getOrSetJson, invalidate } from '../../shared/cache';
import { z } from '../../shared/zod';
import { DEFAULT_BANNED_PHRASES } from './staticChecks';
import { AppSetting } from './models/appSetting.model';

/**
 * Runtime AI settings (spec §6.4, §6.8, §19, US-2.6, US-10.1): env gives the defaults,
 * app_settings rows override them. Cached in Redis for ≤ 60 s, so a change made in the admin
 * console takes effect within a minute on every API and worker process.
 */
export const AiSettingsSchema = z
  .object({
    aiDailyBudgetUsd: z.number().min(0).max(100_000),
    teacherDailyQuota: z.number().int().min(0).max(10_000),
    /** userId → personal daily quota (overrides teacherDailyQuota). */
    quotaOverrides: z.record(z.uuid(), z.number().int().min(0).max(10_000)),
    teacherConcurrentJobs: z.number().int().min(1).max(50),
    poolMultiplier: z.number().min(1).max(10),
    minBatch: z.number().int().min(1).max(100),
    maxJobSize: z.number().int().min(1).max(500),
    seedTarget: z.number().int().min(1).max(1000),
    dedupeSimilarity: z.number().min(0.5).max(1),
    verifyMinConfidence: z.number().min(0).max(1),
    bannedPhrases: z.array(z.string().trim().min(1).max(100)).max(500),
  })
  .openapi('AiSettings');
export type AiSettings = z.infer<typeof AiSettingsSchema>;

/** PUT body: any subset of the settings. */
export const AiSettingsPatch = AiSettingsSchema.partial().openapi('AiSettingsPatch');
export type AiSettingsPatch = z.infer<typeof AiSettingsPatch>;

/** Seed jobs may produce up to this many questions (spec §6.4). */
export const SEED_MAX_JOB_SIZE = 200;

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

const CACHE_KEY = 'ai:settings';
const CACHE_TTL_SEC = 60;
const KEYS = Object.keys(AiSettingsSchema.shape) as (keyof AiSettings)[];

/** Merge stored rows over the defaults; a stored value that fails validation is ignored. */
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

/** The effective settings (app_settings over env), cached ≤ 60 s. */
export const getSettings = (): Promise<AiSettings> =>
  getOrSetJson(CACHE_KEY, CACHE_TTL_SEC, async () =>
    mergeSettings(await AppSetting.findAll({ attributes: ['key', 'value'], raw: true })),
  );

/** Upsert the given keys (caller audits). Returns the new effective settings. */
export const saveSettings = async (patch: AiSettingsPatch, updatedBy: string): Promise<AiSettings> => {
  for (const key of Object.keys(patch) as (keyof AiSettings)[]) {
    if (patch[key] === undefined) continue;
    await AppSetting.upsert({ key, value: patch[key], updatedBy, updatedAt: new Date() });
  }
  await invalidate(CACHE_KEY);
  return mergeSettings(await AppSetting.findAll({ attributes: ['key', 'value'], raw: true }));
};

/** This user's daily generated-question quota. */
export const quotaFor = (s: AiSettings, userId: string) => s.quotaOverrides[userId] ?? s.teacherDailyQuota;
