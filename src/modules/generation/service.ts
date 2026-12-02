import { env } from '../../config/env';
import { logger } from '../../config/logger';
import { getQueue, QUEUE_NAMES } from '../../config/queue.config';
import { cacheRedis, redis } from '../../config/redis';
import { getOrSetJson, invalidate } from '../../shared/cache';
import type { Ctx } from '../../shared/ctx';
import type { Language } from '../../shared/enums';
import { conflict, forbidden, notFound, validationFailed } from '../../shared/errors';
import { newId } from '../../shared/ids';
import { can } from '../../shared/permissions';
import { audit } from '../admin/audit.service';
import * as identity from '../identity/service';
// questionbank/service also imports this module (a cycle). Safe: only namespace objects are
// imported and their functions are called at runtime, never while modules are still loading.
import * as questionbank from '../questionbank/service';
import * as taxonomy from '../taxonomy/service';
import { PROMPT_VERSION } from '../../ai';
import { checkBudget, spentToday } from './budget';
import { publishProgress, TERMINAL_STATUSES } from './events';
import type { GenerationJob } from './models/generationJob.model';
import { computeGap } from './planner';
import { runVerification } from './processors/verify';
import * as repo from './repo';
import type { AiUsageQuery, AiUsageReportDto, GenerationJobDto, PlanBody, PlanResultDto } from './schemas';
import {
  getSettings,
  saveSettings,
  SEED_MAX_JOB_SIZE,
  type AiSettings,
  type AiSettingsPatch,
} from './settings';

/**
 * Generation module: exported service (AI-plan §4 S2 item 8). The question bank calls
 * staticChecks / enqueueVerification / invalidatePoolCache with fixed signatures.
 */
export { staticChecks, DEFAULT_BANNED_PHRASES, type CheckItem, type CheckResult } from './staticChecks';
export { getSettings } from './settings';

/** One subtopic + language + difficulty: the unit pools and generation work on. */
export interface Bucket {
  subtopicId: string;
  language: Language;
  difficulty: number;
}

// ================================================================ pool cache (spec §6.4)
// countPublished is per tenant (shared bank + the school's own), so each tenant has its own
// key; a per-bucket set lists them so invalidation clears every tenant at once.
const POOL_TTL_SEC = 60;
const bucketKey = (b: Bucket) => `${b.subtopicId}:${b.language}:${b.difficulty}`;
const poolKey = (b: Bucket, tenantId: string | null) => `pool:${tenantId ?? 'shared'}:${bucketKey(b)}`;
const poolSetKey = (b: Bucket) => `poolkeys:${bucketKey(b)}`;

/** Published questions in the bucket this tenant can draw from, cached ≤ 60 s. */
export const poolCount = async (b: Bucket, tenantId: string | null): Promise<number> => {
  const key = poolKey(b, tenantId);
  try {
    await cacheRedis
      .multi()
      .sadd(poolSetKey(b), key)
      .expire(poolSetKey(b), 24 * 3600)
      .exec();
  } catch {
    /* cache is best-effort */
  }
  return getOrSetJson(key, POOL_TTL_SEC, () => questionbank.countPublished(b, tenantId));
};

/** Drop every tenant's cached pool count for a bucket (after publish/retire/restore, job end). */
export const invalidatePoolCache = async (bucket: Bucket): Promise<void> => {
  try {
    const keys = await cacheRedis.smembers(poolSetKey(bucket));
    await invalidate(...keys, poolSetKey(bucket));
  } catch (err) {
    logger.warn('[generation] invalidatePoolCache failed (TTL bounds staleness)', {
      ...bucket,
      error: (err as Error).message,
    });
  }
};

// ================================================================ verification queue
/**
 * Queue embed + near-duplicate check + AI verification for a teacher-authored/imported question
 * (AI-plan S2 item 4). The processor ends with questionbank.setVerification().
 * Never throws: a failed enqueue must not fail the teacher's save (the question then stays
 * `generated`; the backfill script picks it up).
 */
export const enqueueVerification = async (questionId: string): Promise<void> => {
  try {
    if (env.AI_VERIFY_INLINE) {
      await runVerification(questionId, { lastAttempt: true });
      return;
    }
    await getQueue(QUEUE_NAMES.verification).add(
      'verify',
      { questionId },
      { jobId: `verify-${questionId}-${Date.now()}` },
    );
  } catch (err) {
    logger.error('[generation] enqueueVerification failed', { questionId, error: (err as Error).message });
  }
};

// ================================================================ jobs
const toNumber = (v: unknown) => Number(v ?? 0);

export const toJobDto = (j: GenerationJob): GenerationJobDto => ({
  id: j.id,
  subtopicId: j.subtopicId,
  language: j.language,
  difficulty: j.difficulty,
  kind: j.kind,
  status: j.status,
  requestedBy: j.requestedBy,
  requestedCount: j.requestedCount,
  availableCount: j.availableCount,
  targetCount: j.targetCount,
  producedCount: j.producedCount,
  acceptedCount: j.acceptedCount,
  flaggedCount: j.flaggedCount,
  rejectionCounts: j.rejectionCounts ?? {},
  costUsd: toNumber(j.costUsdMicros) / 1e6,
  error: j.error ?? null,
  resumeAt: j.resumeAt ? j.resumeAt.toISOString() : null,
  createdAt: j.createdAt.toISOString(),
  startedAt: j.startedAt ? j.startedAt.toISOString() : null,
  finishedAt: j.finishedAt ? j.finishedAt.toISOString() : null,
});

const LOCK_TTL_MS = 10 * 60 * 1000;
export const lockKey = (b: Bucket) => `genlock:${bucketKey(b)}`;

/** Release the bucket lock only if this job still holds it. */
export const releaseLock = async (b: Bucket, jobId: string) => {
  try {
    await redis.eval(
      "if redis.call('get', KEYS[1]) == ARGV[1] then return redis.call('del', KEYS[1]) else return 0 end",
      1,
      lockKey(b),
      jobId,
    );
  } catch (err) {
    logger.warn('[generation] lock release failed (expires on its own)', {
      jobId,
      error: (err as Error).message,
    });
  }
};

/** Keep the lock alive while a long job runs (the partial unique index stays the final guard). */
export const refreshLock = async (b: Bucket, jobId: string) => {
  try {
    await redis.eval(
      "if redis.call('get', KEYS[1]) == ARGV[1] then return redis.call('pexpire', KEYS[1], ARGV[2]) else return 0 end",
      1,
      lockKey(b),
      jobId,
      String(LOCK_TTL_MS),
    );
  } catch {
    /* best-effort */
  }
};

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** The job another request is creating right now: wait briefly for its row to commit. */
const waitForJob = async (jobId: string) => {
  for (let i = 0; i < 20; i++) {
    const j = await repo.findJob(jobId);
    if (j) return j;
    await sleep(50);
  }
  return null;
};

const attach = (
  job: GenerationJob | null,
  jobId: string,
  available: number,
  needed: number,
): PlanResultDto => ({
  action: 'attach',
  jobId,
  ...(job ? { job: toJobDto(job) } : {}),
  available,
  needed,
  dryRun: false,
});

/**
 * Spec §6.4 cache-first request flow. dryRun (POST /generation/plan) answers use_bank / attach /
 * generating without creating anything; POST /generation/jobs creates the job.
 */
export const planGeneration = async (
  ctx: Ctx,
  body: PlanBody,
  opts: { dryRun: boolean },
): Promise<PlanResultDto> => {
  if (body.kind === 'seed' && !can(ctx.role, 'ai.seed'))
    throw forbidden('Only content admins can run seed jobs');
  const sub = await taxonomy.assertActiveSubtopic(body.subtopicId);
  if (!sub.languages.includes(body.language)) {
    throw validationFailed('This subtopic is not offered in that language', [
      { path: 'language', message: 'Not offered' },
    ]);
  }
  const bucket: Bucket = {
    subtopicId: body.subtopicId,
    language: body.language,
    difficulty: body.difficulty,
  };
  const s = await getSettings();
  const available = await poolCount(bucket, ctx.tenantId);
  const gap = computeGap({
    requestedCount: body.count,
    available,
    mode: body.mode,
    kind: body.kind,
    poolMultiplier: s.poolMultiplier,
    minBatch: s.minBatch,
    maxJobSize: s.maxJobSize,
    seedMaxJobSize: SEED_MAX_JOB_SIZE,
  });
  if (gap.action === 'use_bank') return { ...gap, dryRun: opts.dryRun }; // NO AI call, no job

  const existing = await repo.findActiveJob(bucket);
  if (existing) return { ...attach(existing, existing.id, available, gap.needed), dryRun: opts.dryRun };

  await checkBudget(ctx, s, gap.target);
  if (opts.dryRun)
    return { action: 'generating', available, needed: gap.needed, target: gap.target, dryRun: true };

  const jobId = newId();
  const locked = await redis.set(lockKey(bucket), jobId, 'PX', LOCK_TTL_MS, 'NX');
  if (locked !== 'OK') {
    const holder = await redis.get(lockKey(bucket));
    const job = holder ? await waitForJob(holder) : await repo.findActiveJob(bucket);
    if (job || holder) return attach(job, job?.id ?? holder!, available, gap.needed);
    throw conflict('Another request is starting a job for these questions; please try again');
  }

  const job = await repo.insertJobIfFree({
    id: jobId,
    tenantId: ctx.tenantId,
    requestedBy: ctx.userId,
    subtopicId: bucket.subtopicId,
    language: bucket.language,
    difficulty: bucket.difficulty,
    kind: body.kind,
    requestedCount: body.count,
    availableCount: available,
    targetCount: gap.target,
    status: 'queued',
    promptVersion: PROMPT_VERSION,
  });
  if (!job) {
    // the partial unique index (final guard) says another job won
    await releaseLock(bucket, jobId);
    const winner = await repo.findActiveJob(bucket);
    if (winner) return attach(winner, winner.id, available, gap.needed);
    throw conflict('Another request is starting a job for these questions; please try again');
  }

  await audit.record(ctx, 'generation.job_create', 'generation_job', job.id, null, toJobDto(job));
  // BullMQ jobId = DB id → enqueueing twice is a no-op. Seed jobs wait behind teacher jobs.
  await getQueue(QUEUE_NAMES.generation).add(
    'generate',
    { jobId: job.id },
    { jobId: job.id, priority: body.kind === 'seed' ? 10 : 1 },
  );
  return {
    action: 'generating',
    jobId: job.id,
    job: toJobDto(job),
    available,
    needed: gap.needed,
    target: gap.target,
    dryRun: false,
  };
};

/** GET /generation/jobs/:id: any user who may generate can follow a job (they attach to it). */
export const getJob = async (_ctx: Ctx, id: string): Promise<GenerationJobDto> => {
  const job = await repo.findJob(id);
  if (!job) throw notFound('Generation job not found');
  return toJobDto(job);
};

/** POST /generation/jobs/:id/cancel: owner or admin; queued, running or paused jobs only. */
export const cancelJob = async (ctx: Ctx, id: string): Promise<GenerationJobDto> => {
  const job = await repo.findJob(id);
  if (!job) throw notFound('Generation job not found');
  const isAdmin = ctx.role === 'super_admin' || ctx.role === 'content_admin';
  if (!isAdmin && job.requestedBy !== ctx.userId)
    throw forbidden('Only the person who started this job can cancel it');
  const before = toJobDto(job);
  const ok = await repo.transitionJob(id, ['queued', 'running', 'paused'], {
    status: 'cancelled',
    finishedAt: new Date(),
  });
  if (!ok) throw conflict('This job has already finished');
  const bucket = { subtopicId: job.subtopicId, language: job.language, difficulty: job.difficulty };
  await releaseLock(bucket, id);
  await invalidatePoolCache(bucket);
  const after = toJobDto((await repo.findJob(id))!);
  await audit.record(ctx, 'generation.job_cancel', 'generation_job', id, before, after);
  await publishProgress(after);
  return after;
};

export const isTerminal = (status: string) => (TERMINAL_STATUSES as readonly string[]).includes(status);

// ================================================================ admin: usage + settings
const DAY_MS = 24 * 3600 * 1000;

/** GET /admin/ai-usage (US-2.6): admins see everyone; teachers (ai_usage_own) see themselves. */
export const getAiUsage = async (ctx: Ctx, q: AiUsageQuery): Promise<AiUsageReportDto> => {
  const all = can(ctx.role, 'admin.ai_usage_all');
  if (!all && !can(ctx.role, 'admin.ai_usage_own')) throw forbidden();
  const to = q.to ? new Date(q.to) : new Date();
  const from = q.from ? new Date(q.from) : new Date(to.getTime() - 30 * DAY_MS);
  if (from >= to) throw validationFailed('"from" must be before "to"');
  const filter = { from, to, userId: all ? q.userId : ctx.userId };

  const [byDay, byModel, byPurpose, byUserRaw, jobs, s, today] = await Promise.all([
    repo.usageGroupedBy(filter, 'day'),
    repo.usageGroupedBy(filter, 'model'),
    repo.usageGroupedBy(filter, 'purpose'),
    all ? repo.usageGroupedBy(filter, 'user_id') : Promise.resolve([]),
    repo.jobTotals(filter),
    getSettings(),
    spentToday(),
  ]);
  const row = (r: { key: string | null; cost: string; calls: string; failed: string }) => ({
    key: r.key,
    costUsd: Number(r.cost) / 1e6,
    calls: Number(r.calls),
    failed: Number(r.failed),
  });
  const names = await identity.getUserNames(byUserRaw.map((r) => r.key).filter((k): k is string => !!k));
  const totalCostUsd = byPurpose.reduce((n, r) => n + Number(r.cost), 0) / 1e6;
  return {
    from: from.toISOString(),
    to: to.toISOString(),
    scope: all ? 'all' : 'own',
    totalCostUsd,
    totalCalls: byPurpose.reduce((n, r) => n + Number(r.calls), 0),
    byDay: byDay.map(row),
    byModel: byModel.map(row),
    byPurpose: byPurpose.map(row),
    byUser: byUserRaw.map((r) => ({ ...row(r), name: r.key ? (names.get(r.key) ?? null) : null })),
    ...jobs,
    acceptanceRate: jobs.produced ? jobs.accepted / jobs.produced : null,
    verificationMismatchRate: jobs.accepted ? jobs.flagged / jobs.accepted : null,
    todaySpendUsd: today / 1e6,
    dailyBudgetUsd: s.aiDailyBudgetUsd,
  };
};

/** GET /admin/settings */
export const getAiSettings = (): Promise<AiSettings> => getSettings();

/** PUT /admin/settings (US-10.1): effective within 60 s, audited with before/after. */
export const updateAiSettings = async (ctx: Ctx, patch: AiSettingsPatch): Promise<AiSettings> => {
  const before = await getSettings();
  const after = await saveSettings(patch, ctx.userId);
  await audit.record(ctx, 'ai.settings_update', 'app_settings', null, before, after);
  return after;
};
