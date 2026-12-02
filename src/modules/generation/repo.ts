import { Op, QueryTypes, UniqueConstraintError, type CreationAttributes, type Transaction } from 'sequelize';
import { sequelize } from '../../config/db.config';
import { ACTIVE_JOB_STATUSES, type GenerationJobStatus } from '../../shared/enums';
import { AiUsageLedger } from './models/aiUsageLedger.model';
import { GenerationJob } from './models/generationJob.model';

/**
 * Generation module queries. Only this module's tables (generation_jobs, ai_usage_ledger,
 * app_settings). Anything on `questions` goes through questionbank/service.ts (house rule).
 * All functions are system-level (jobs are shared work, not tenant-private data).
 */

export interface LedgerRow {
  tenantId: string;
  userId: string | null;
  jobId: string | null;
  provider: AiUsageLedger['provider'];
  model: string;
  purpose: AiUsageLedger['purpose'];
  inputTokens: number;
  outputTokens: number;
  costUsdMicros: number;
  latencyMs: number | null;
  success: boolean;
}

/** One ai_usage_ledger row per AI call attempt. */
export const insertLedgerRow = (row: LedgerRow, t?: Transaction) =>
  AiUsageLedger.create(row, { transaction: t });

// ---------------------------------------------------------------- budgets (spec §6.8)
/** Platform-wide AI spend since `since` (micro-USD). */
export const sumCostSince = async (since: Date): Promise<number> =>
  Number((await AiUsageLedger.sum('costUsdMicros', { where: { createdAt: { [Op.gte]: since } } })) ?? 0);

/** Questions this user has asked the AI for since `since` (job targets; cancelled/failed included). */
export const sumTargetsSince = async (userId: string, since: Date): Promise<number> =>
  Number(
    (await GenerationJob.sum('targetCount', {
      where: { requestedBy: userId, kind: 'on_demand', createdAt: { [Op.gte]: since } },
    })) ?? 0,
  );

/** This user's jobs that are queued, running or paused. */
export const countActiveJobsBy = (userId: string) =>
  GenerationJob.count({ where: { requestedBy: userId, status: [...ACTIVE_JOB_STATUSES] } });

// ---------------------------------------------------------------- jobs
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

/** Insert a job; null when the bucket already has an active job (lost the race). */
export const insertJobIfFree = async (data: CreationAttributes<GenerationJob>) => {
  try {
    return await GenerationJob.create(data);
  } catch (err) {
    if (err instanceof UniqueConstraintError) return null;
    throw err;
  }
};

export const updateJob = (id: string, patch: Partial<GenerationJob['_attributes']>, t?: Transaction) =>
  GenerationJob.update(patch as never, { where: { id }, transaction: t });

/** Move a job to `to` only if it is currently in one of `from` (no lost updates on cancel). */
export const transitionJob = async (
  id: string,
  from: readonly GenerationJobStatus[],
  patch: Partial<GenerationJob['_attributes']> & { status: GenerationJobStatus },
) => {
  const [n] = await GenerationJob.update(patch as never, { where: { id, status: [...from] } });
  return n > 0;
};

// ---------------------------------------------------------------- usage report
export interface UsageFilter {
  from: Date;
  to: Date;
  userId?: string;
}

const usageWhere = (f: UsageFilter) =>
  `created_at >= :from AND created_at < :to${f.userId ? ' AND user_id = :userId' : ''}`;

/** Spend + calls grouped by one column of ai_usage_ledger. */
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

/** Produced / accepted / flagged totals of jobs created in the window. */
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
