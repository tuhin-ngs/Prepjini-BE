import { Op, QueryTypes, UniqueConstraintError, type CreationAttributes, type Transaction } from 'sequelize';
import { sequelize } from '../../config/db.config';
import { ACTIVE_JOB_STATUSES, type GenerationJobStatus } from '../../shared/enums';
import { AiUsageLedger } from './models/aiUsageLedger.model';
import { GenerationJob } from './models/generationJob.model';

/**
 * Generation module queries (the data-access layer of src/modules/generation).
 * Callers: budget.ts, ledger.ts, service.ts and the worker processors.
 *
 * Only this module's tables (generation_jobs, ai_usage_ledger, app_settings). Anything on
 * `questions` goes through questionbank/service.ts (house rule).
 * All functions are system-level (jobs are shared work, not tenant-private data), so they do
 * not filter by tenant.
 */

/** One AI call attempt, as written to ai_usage_ledger (see models/aiUsageLedger.model.ts). */
export interface LedgerRow {
  /** Tenant of the person who caused the call. */
  tenantId: string;
  /** User who caused the call, or null. */
  userId: string | null;
  /** Generation job the call belongs to, or null. */
  jobId: string | null;
  /** 'gemini' | 'fake' | 'ollama'. */
  provider: AiUsageLedger['provider'];
  /** Model id used for the call. */
  model: string;
  /** 'generate' | 'verify' | 'embed'. */
  purpose: AiUsageLedger['purpose'];
  /** Prompt tokens sent. */
  inputTokens: number;
  /** Tokens the model returned. */
  outputTokens: number;
  /** Cost in micro-USD (1 USD = 1,000,000). */
  costUsdMicros: number;
  /** How long the call took in milliseconds, or null if unknown. */
  latencyMs: number | null;
  /** false when the attempt failed. */
  success: boolean;
}

/** Insert one ai_usage_ledger row per AI call attempt. Optional transaction `t`. */
export const insertLedgerRow = (row: LedgerRow, t?: Transaction) =>
  AiUsageLedger.create(row, { transaction: t });

// ---------------------------------------------------------------- budgets (spec §6.8)
/**
 * Platform-wide AI spend since `since` (micro-USD), across all tenants and users.
 * budget.ts passes 00:00 IST today. SUM of no rows is null, so `?? 0` turns that into 0.
 */
export const sumCostSince = async (since: Date): Promise<number> =>
  Number((await AiUsageLedger.sum('costUsdMicros', { where: { createdAt: { [Op.gte]: since } } })) ?? 0);

/**
 * Questions this user has asked the AI for since `since` (job targets; cancelled/failed included).
 * This is what the teacher daily quota counts. Only 'on_demand' jobs count (seed jobs do not).
 * Targets, not accepted counts, are summed so the quota is used up when the job is created.
 */
export const sumTargetsSince = async (userId: string, since: Date): Promise<number> =>
  Number(
    (await GenerationJob.sum('targetCount', {
      where: { requestedBy: userId, kind: 'on_demand', createdAt: { [Op.gte]: since } },
    })) ?? 0,
  );

/** Number of this user's jobs that are queued, running or paused (for the concurrency limit). */
export const countActiveJobsBy = (userId: string) =>
  GenerationJob.count({ where: { requestedBy: userId, status: [...ACTIVE_JOB_STATUSES] } });

// ---------------------------------------------------------------- jobs
/**
 * Load a job by id (null if missing).
 * With a transaction `t` and `lock = true`, the row is locked FOR UPDATE until `t` ends.
 */
export const findJob = (id: string, t?: Transaction, lock = false) =>
  GenerationJob.findByPk(id, { transaction: t, lock: lock ? t?.LOCK.UPDATE : undefined });

/** The queued/running/paused job of a bucket, if any (one at most: partial unique index). */
export const findActiveJob = (b: { subtopicId: string; language: string; difficulty: number }) =>
  GenerationJob.findOne({
    where: {
      subtopicId: b.subtopicId,
      language: b.language,
      difficulty: b.difficulty,
      status: [...ACTIVE_JOB_STATUSES],
    },
  });

/**
 * Insert a job; null when the bucket already has an active job (lost the race).
 * The DB index `one_active_job_per_bucket` (bootstrap.sql) allows only one queued/running/paused
 * job per bucket. If two requests insert at the same time, the second gets a
 * UniqueConstraintError; we return null so the caller can attach to the winner. Other errors are
 * re-thrown.
 */
export const insertJobIfFree = async (data: CreationAttributes<GenerationJob>) => {
  try {
    return await GenerationJob.create(data);
  } catch (err) {
    if (err instanceof UniqueConstraintError) return null;
    throw err;
  }
};

/**
 * Unconditionally update some columns of a job (counters, cost, etc.).
 * For status changes use transitionJob() instead, so a cancel is never overwritten.
 */
export const updateJob = (id: string, patch: Partial<GenerationJob['_attributes']>, t?: Transaction) =>
  GenerationJob.update(patch as never, { where: { id }, transaction: t });

/**
 * Move a job to the new status (`patch.status`) only if it is currently in one of `from`
 * (no lost updates on cancel).
 *
 * Why: the API (cancel) and the worker (pause/finish) can change the same job at the same time.
 * If we first read the status and then wrote the new one, the worker could overwrite a cancel
 * that happened in between ("lost update"). Instead we run ONE conditional statement:
 *   UPDATE generation_jobs SET … WHERE id = :id AND status IN (:from)
 * The database applies it atomically. If someone else already changed the status, no row
 * matches and nothing is written.
 *
 * @param id    Job id.
 * @param from  Statuses the job is allowed to be in right now.
 * @param patch New values; must include the new `status`.
 * @returns true if the job was updated, false if its status was not in `from`.
 */
export const transitionJob = async (
  id: string,
  from: readonly GenerationJobStatus[],
  patch: Partial<GenerationJob['_attributes']> & { status: GenerationJobStatus },
) => {
  const [n] = await GenerationJob.update(patch as never, { where: { id, status: [...from] } });
  return n > 0;
};

// ---------------------------------------------------------------- usage report
/** Filter for the admin AI usage report (GET /admin/ai-usage). */
export interface UsageFilter {
  /** Start of the window (inclusive). */
  from: Date;
  /** End of the window (exclusive). */
  to: Date;
  /** Only this user's rows; undefined = everyone. */
  userId?: string;
}

/**
 * SQL WHERE text for ai_usage_ledger: created_at in [from, to), plus the user filter if given.
 * Values are passed as named replacements (:from, :to, :userId), never pasted into the SQL.
 */
const usageWhere = (f: UsageFilter) =>
  `created_at >= :from AND created_at < :to${f.userId ? ' AND user_id = :userId' : ''}`;

/**
 * Spend + calls grouped by one column of ai_usage_ledger.
 *
 * @param f      Time window and optional user.
 * @param column 'day' | 'model' | 'purpose' | 'user_id'. Only these fixed values are put into the
 *               SQL text, so this is safe from SQL injection.
 * @returns Rows `{ key, cost, calls, failed }`, sorted by key. Postgres returns the sums/counts as
 *          strings (bigint), so the caller converts them with Number(). `cost` is micro-USD.
 *
 * How the 'day' grouping works:
 * 1. created_at is stored as a UTC instant (timestamptz).
 * 2. `AT TIME ZONE 'Asia/Kolkata'` turns it into the India wall-clock time (UTC+5:30).
 * 3. `to_char(…, 'YYYY-MM-DD')` keeps only the IST date, so a call at 20:00 UTC on 2 Dec is
 *    counted on 3 Dec (01:30 IST). This matches the IST day used by the budgets.
 * Other columns are grouped by their plain value. `failed` counts rows with success = false.
 */
export const usageGroupedBy = (f: UsageFilter, column: 'day' | 'model' | 'purpose' | 'user_id') => {
  const expr = column === 'day' ? "to_char(created_at AT TIME ZONE 'Asia/Kolkata', 'YYYY-MM-DD')" : column;
  return sequelize.query<{ key: string | null; cost: string; calls: string; failed: string }>(
    `SELECT ${expr} AS key, SUM(cost_usd_micros) AS cost, COUNT(*) AS calls,
            COUNT(*) FILTER (WHERE NOT success) AS failed
       FROM ai_usage_ledger WHERE ${usageWhere(f)}
      GROUP BY 1 ORDER BY 1`,
    { replacements: { from: f.from, to: f.to, userId: f.userId ?? null }, type: QueryTypes.SELECT },
  );
};

/**
 * Produced / accepted / flagged totals of jobs created in the window (and the job count).
 * Filtered by requested_by when `f.userId` is set. COALESCE turns "no rows" into 0.
 * Postgres returns the numbers as strings, so they are converted with Number().
 */
export const jobTotals = async (f: UsageFilter) => {
  const [row] = await sequelize.query<{ produced: string; accepted: string; flagged: string; jobs: string }>(
    `SELECT COALESCE(SUM(produced_count),0) AS produced, COALESCE(SUM(accepted_count),0) AS accepted,
            COALESCE(SUM(flagged_count),0) AS flagged, COUNT(*) AS jobs
       FROM generation_jobs
      WHERE created_at >= :from AND created_at < :to${f.userId ? ' AND requested_by = :userId' : ''}`,
    { replacements: { from: f.from, to: f.to, userId: f.userId ?? null }, type: QueryTypes.SELECT },
  );
  return {
    produced: Number(row?.produced ?? 0),
    accepted: Number(row?.accepted ?? 0),
    flagged: Number(row?.flagged ?? 0),
    jobs: Number(row?.jobs ?? 0),
  };
};
