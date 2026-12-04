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
// requests/service also imports this module (a cycle); same rule as questionbank above.
import * as requests from '../requests/service';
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
 *
 * What lives here:
 * - the per-tenant pool-count cache (how many published questions a bucket already has),
 * - enqueueVerification (embed + AI-verify one teacher-authored / imported question),
 * - planGeneration: the spec §6.4 "use the bank, attach to a running job, or start one job" flow,
 *   including the Redis lock that makes many parallel requests start only ONE job per bucket,
 * - job read / cancel, and the admin AI-usage report and AI settings.
 * The worker that actually runs a job is processors/generate.ts.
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
//
// Keys used (all in the cache Redis):
//   pool:{tenantId | 'shared'}:{subtopicId}:{language}:{difficulty} → cached count (JSON number)
//   poolkeys:{subtopicId}:{language}:{difficulty}                    → Redis SET of the pool:* keys
//                                                                      created for that bucket
// invalidatePoolCache only receives a bucket (its signature is fixed and has no tenant), so it
// reads the SET to find every tenant's key for that bucket and deletes them all.

/** How long a cached pool count lives (seconds). Short, so a missed invalidation heals quickly. */
const POOL_TTL_SEC = 60;
/** "subtopic:language:difficulty": the shared suffix of every per-bucket key (cache + lock). */
const bucketKey = (b: Bucket) => `${b.subtopicId}:${b.language}:${b.difficulty}`;
/** Cache key of one tenant's count for one bucket (a null tenant uses 'shared'). */
const poolKey = (b: Bucket, tenantId: string | null) => `pool:${tenantId ?? 'shared'}:${bucketKey(b)}`;
/** Key of the Redis SET that lists every poolKey created for this bucket. */
const poolSetKey = (b: Bucket) => `poolkeys:${bucketKey(b)}`;

/**
 * Published questions in the bucket this tenant can draw from, cached ≤ 60 s.
 * Inputs: the bucket and the caller's tenant id (may be null; passed on to countPublished).
 * Output: the count (from cache, or from questionbank.countPublished on a miss).
 * Steps: 1) register this tenant's key in the bucket's SET (kept 24 h) so invalidation can
 * find it; this is best-effort and its errors are ignored; 2) cache-aside read via getOrSetJson.
 */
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

/**
 * Drop every tenant's cached pool count for a bucket (after publish/retire/restore, job end).
 * Reads the bucket's SET of keys, then deletes those keys and the SET itself.
 * Never throws: on a Redis error it only logs a warning, because the 60 s TTL limits how long
 * a stale count can live anyway.
 */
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
 * Put one "verify this question" job on the `verification` queue, ALWAYS (ignores
 * AI_VERIFY_INLINE) and THROWS if Redis/BullMQ refuses it. Used by enqueueVerification below
 * and by the backfill script's --queue mode, which needs to know when adding a job failed.
 * The BullMQ job id includes Date.now(), so verifying the same question again later (e.g. after
 * an edit) is a new job, not a silently ignored duplicate.
 */
export const addVerificationJob = (questionId: string) =>
  getQueue(QUEUE_NAMES.verification).add(
    'verify',
    { questionId },
    { jobId: `verify-${questionId}-${Date.now()}` },
  );

/**
 * Queue embed + near-duplicate check + AI verification for a teacher-authored/imported question
 * (AI-plan S2 item 4). The processor ends with questionbank.setVerification().
 * Never throws: a failed enqueue must not fail the teacher's save (the question then stays
 * `generated`; the backfill script picks it up).
 *
 * Two modes:
 * - AI_VERIFY_INLINE=true (tests, local dev without a worker): run the verification right here,
 *   inside the request, as the last attempt (so an AI failure stores a "failed verification"
 *   and sends the question to human review instead of throwing).
 * - otherwise: add a job to the `verification` queue. The BullMQ job id includes Date.now(), so
 *   re-verifying the same question later (e.g. after an edit) is a new job, not a no-op.
 */
export const enqueueVerification = async (questionId: string): Promise<void> => {
  try {
    if (env.AI_VERIFY_INLINE) {
      await runVerification(questionId, { lastAttempt: true });
      return;
    }
    await addVerificationJob(questionId);
  } catch (err) {
    logger.error('[generation] enqueueVerification failed', { questionId, error: (err as Error).message });
  }
};

// ================================================================ jobs
/** null/undefined → 0, anything else → Number (costUsdMicros may come back from pg as a string). */
const toNumber = (v: unknown) => Number(v ?? 0);

/**
 * DB row → API shape. Cost is stored in micro-dollars (integer) and returned as USD;
 * dates become ISO strings; missing rejection counts become {}.
 */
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
  publishedCount: j.publishedCount ?? 0,
  untilVerified: j.untilVerified ?? false,
  requestId: j.requestId ?? null,
  rejectionCounts: j.rejectionCounts ?? {},
  costUsd: toNumber(j.costUsdMicros) / 1e6,
  error: j.error ?? null,
  resumeAt: j.resumeAt ? j.resumeAt.toISOString() : null,
  createdAt: j.createdAt.toISOString(),
  startedAt: j.startedAt ? j.startedAt.toISOString() : null,
  finishedAt: j.finishedAt ? j.finishedAt.toISOString() : null,
});

// ---- bucket lock (Redis) ----
// While a job for a bucket is being created/run, Redis key genlock:{bucket} holds that job's id.
// It is the FAST guard against two jobs for the same bucket; the DB partial unique index
// `one_active_job_per_bucket` (bootstrap.sql) is the FINAL guard if the lock is ever lost.

/**
 * Lock lifetime (10 min). If a worker dies the lock frees itself; a healthy running job keeps
 * extending it with refreshLock after every batch.
 */
const LOCK_TTL_MS = 10 * 60 * 1000;
/** Redis key of the bucket lock; its value is the id of the job that holds it. */
export const lockKey = (b: Bucket) => `genlock:${bucketKey(b)}`;

/**
 * Release the bucket lock only if this job still holds it.
 * Why compare first: the lock may have expired and been taken by ANOTHER job; a plain DEL would
 * delete that other job's lock. The Lua script does "get, compare with jobId, del" atomically
 * inside Redis, so nothing can change the key between the check and the delete.
 * Never throws: on error it logs a warning; the lock then simply expires after its TTL.
 */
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

/**
 * Keep the lock alive while a long job runs (the partial unique index stays the final guard).
 * Same compare-first Lua idea as releaseLock: reset the TTL to LOCK_TTL_MS (PEXPIRE) only if
 * the key still holds this jobId, so we never extend another job's lock.
 * Best-effort: errors are ignored.
 */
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

/** Promise that resolves after `ms` milliseconds. */
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * The job another request is creating right now: wait briefly for its row to commit.
 * Why: the lock holder sets the Redis lock BEFORE it inserts the DB row, so a request that lost
 * the lock can see the holder's job id while the row does not exist yet. We poll the DB every
 * 50 ms, at most 20 times (about 1 s). Returns the row, or null if it never appeared.
 */
const waitForJob = async (jobId: string) => {
  for (let i = 0; i < 20; i++) {
    const j = await repo.findJob(jobId);
    if (j) return j;
    await sleep(50);
  }
  return null;
};

/**
 * Build the "attach" answer: the caller should follow an existing job instead of starting one.
 * `job` may be null when we only know the job id (the holder's row was not visible yet);
 * then the `job` field is left out and the client follows the id. dryRun is always false here.
 */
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
 *
 * Inputs: the caller's ctx, the request body (bucket, count, mode, kind) and { dryRun }.
 * Output: PlanResultDto with action 'use_bank' | 'attach' | 'generating'.
 * Throws: 403 (seed job without ai.seed), validation error (language not offered), errors from
 * assertActiveSubtopic, 402 / 429 from checkBudget (budget, teacher quota, concurrency),
 * 409 conflict when another request is starting a job and we cannot find it.
 *
 * Walkthrough:
 *  1. Permission + subtopic checks; build the bucket (subtopic + language + difficulty).
 *  2. Pool count for this tenant (cached ≤ 60 s) and computeGap → how many are missing.
 *     Enough in the bank → 'use_bank' (no AI call, no job).
 *  3. An active job (queued/running/paused) already exists for the bucket → 'attach' to it.
 *  4. checkBudget (platform cap, teacher quota and concurrency). Dry run stops here.
 *  5. Generate the new job id FIRST, then try to take the Redis lock with SET NX PX
 *     (NX = only if nobody holds it; PX = expires after LOCK_TTL_MS). The lock value is our id,
 *     so others can find our job and only we can release it.
 *  6. Lock not acquired → someone else is creating the job: read the holder's id from the lock
 *     and wait for its row (waitForJob), then 'attach'. If the lock vanished meanwhile, look for
 *     any active job. Nothing found at all → 409 "please try again".
 *  7. Insert the row with insertJobIfFree. The partial unique index `one_active_job_per_bucket`
 *     is the final guard (e.g. the lock expired or Redis lost it): on conflict it returns null,
 *     we release our lock and 'attach' to the winner (or 409 if it cannot be found).
 *  8. Audit, then enqueue on BullMQ with jobId = DB id, so enqueueing the same job twice is a
 *     no-op. Seed jobs get priority 10 (lower priority than teacher jobs at 1) and wait behind them.
 *
 * Why 20 parallel requests for one empty bucket give exactly 1 job: all may pass steps 2–4, but
 * only one SET NX succeeds; the other 19 read the holder's id and attach to that job. If the
 * lock ever fails, the unique index still rejects a second active row and the loser attaches.
 */
export const planGeneration = async (
  ctx: Ctx,
  body: PlanBody,
  opts: { dryRun: boolean },
): Promise<PlanResultDto> => {
  if ((body.kind === 'seed' || body.kind === 'exact') && !can(ctx.role, 'ai.seed'))
    throw forbidden('Only content admins can run seed or exact jobs');
  if (body.kind !== 'exact' && (body.untilVerified || body.requestId))
    throw validationFailed('untilVerified and requestId are only for exact jobs');
  const exact = body.kind === 'exact';
  // a linked request must still be open (pending); checked before any AI spend
  if (body.requestId) await requests.assertCanFulfil(body.requestId);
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
  // An exact job asks for its own N: attaching to another job would give the admin a different
  // number, so refuse and point at the running job instead.
  if (existing && exact)
    throw conflict('A generation job for these questions is already running; wait for it to finish', {
      jobId: existing.id,
    });
  if (existing) return { ...attach(existing, existing.id, available, gap.needed), dryRun: opts.dryRun };

  await checkBudget(ctx, s, gap.target);
  if (opts.dryRun)
    return { action: 'generating', available, needed: gap.needed, target: gap.target, dryRun: true };

  // step 5: id first, so the lock value points at the job we are about to insert
  const jobId = newId();
  const locked = await redis.set(lockKey(bucket), jobId, 'PX', LOCK_TTL_MS, 'NX');
  if (locked !== 'OK') {
    // step 6: another request holds the lock; attach to its job instead of starting a second one
    const holder = await redis.get(lockKey(bucket));
    const job = holder ? await waitForJob(holder) : await repo.findActiveJob(bucket);
    if (exact && (job || holder))
      throw conflict('A generation job for these questions is already running; wait for it to finish', {
        jobId: job?.id ?? holder,
      });
    if (job || holder) return attach(job, job?.id ?? holder!, available, gap.needed);
    throw conflict('Another request is starting a job for these questions; please try again');
  }

  // step 7: insert; null means the unique index rejected it (another active job exists)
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
    untilVerified: exact && body.untilVerified,
    requestId: body.requestId ?? null,
  });
  if (!job) {
    // the partial unique index (final guard) says another job won
    await releaseLock(bucket, jobId);
    const winner = await repo.findActiveJob(bucket);
    if (winner && exact)
      throw conflict('A generation job for these questions is already running; wait for it to finish', {
        jobId: winner.id,
      });
    if (winner) return attach(winner, winner.id, available, gap.needed);
    throw conflict('Another request is starting a job for these questions; please try again');
  }

  await audit.record(ctx, 'generation.job_create', 'generation_job', job.id, null, toJobDto(job));
  if (body.requestId) await requests.markGenerating(ctx, body.requestId, job.id);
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

/** System use (requests module): the raw job row, or null. */
export const findJobRow = (id: string) => repo.findJob(id);

/** GET /generation/jobs/:id: any user who may generate can follow a job (they attach to it). */
export const getJob = async (_ctx: Ctx, id: string): Promise<GenerationJobDto> => {
  const job = await repo.findJob(id);
  if (!job) throw notFound('Generation job not found');
  return toJobDto(job);
};

/**
 * POST /generation/jobs/:id/cancel: owner or admin; queued, running or paused jobs only.
 * Throws 404 (no job), 403 (not owner/admin), 409 (already finished).
 * The status change is conditional (transitionJob), so a job that finishes at the same moment
 * is not overwritten. Then: release the bucket lock, clear the pool cache, audit, and publish
 * the new state so SSE listeners see `cancelled`. The worker notices the cancel before its next
 * batch; questions already saved are kept.
 */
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
  await requests.onJobFinished(id);
  return after;
};

/** True when the job has finished for good (completed, partially_completed, failed, cancelled). */
export const isTerminal = (status: string) => (TERMINAL_STATUSES as readonly string[]).includes(status);

// ================================================================ admin: usage + settings
/** One day in milliseconds (default report window is the last 30 days). */
const DAY_MS = 24 * 3600 * 1000;

/**
 * GET /admin/ai-usage (US-2.6): admins see everyone; teachers (ai_usage_own) see themselves.
 * Throws 403 without either permission, validation error when from ≥ to.
 * Costs are stored in micro-dollars and returned in USD. acceptanceRate = accepted / produced;
 * verificationMismatchRate = flagged / accepted (null when the divisor is 0).
 */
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
