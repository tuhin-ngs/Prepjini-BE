import { Op, QueryTypes, type CreationAttributes, type Transaction, type WhereOptions } from 'sequelize';
import { sequelize } from '../../config/db.config';
import type { Ctx } from '../../shared/ctx';
import type { Language, QuestionStatus, QuestionSource } from '../../shared/enums';
import { Question } from './models/question.model';
import { QuestionOption } from './models/questionOption.model';
import { QuestionReport, QuestionReview } from './models/questionReview.model';

/**
 * Question bank repository.
 * Tenant scoping: every ctx-taking read is limited to the shared bank (owner_tenant_id NULL)
 * plus the caller's own tenant. Functions without ctx are for the system / AI pipeline only and
 * say so in their name or comment.
 */

const scopeWhere = (ctx: Pick<Ctx, 'tenantId'>): WhereOptions => ({
  [Op.or]: [{ ownerTenantId: null }, { ownerTenantId: ctx.tenantId }],
});

// ---------------------------------------------------------------- questions
export const findById = (id: string, t?: Transaction, lock = false) =>
  Question.findByPk(id, { transaction: t, ...(lock && t ? { lock: t.LOCK.UPDATE } : {}) });

/** Questions by id, no scope check (callers already filtered the ids). */
export const findByIds = (ids: string[]) => (ids.length ? Question.findAll({ where: { id: ids } }) : []);

/** Live (not rejected/retired) question with this hash, anywhere (q_hash_live is global). */
export const findLiveByHash = (hash: string, excludeId?: string, t?: Transaction) =>
  Question.findOne({
    where: {
      contentHash: hash,
      status: { [Op.notIn]: ['rejected', 'retired'] },
      ...(excludeId ? { id: { [Op.ne]: excludeId } } : {}),
    },
    transaction: t,
  });

/** Insert a question row (options go in with createOptions in the SAME transaction). */
export const createQuestion = (data: CreationAttributes<Question>, t: Transaction) =>
  Question.create(data, { transaction: t });

/** Insert the 4 options; the DB trigger checks "4 options, 1 correct" at commit. */
export const createOptions = (rows: CreationAttributes<QuestionOption>[], t: Transaction) =>
  QuestionOption.bulkCreate(rows, { transaction: t });

/** Options of many questions in one query: Map questionId → options in canonical order. */
export const findOptions = async (questionIds: string[], t?: Transaction) => {
  const map = new Map<string, QuestionOption[]>();
  if (!questionIds.length) return map;
  const rows = await QuestionOption.findAll({
    where: { questionId: questionIds },
    order: [['canonicalPos', 'ASC']],
    transaction: t,
  });
  for (const r of rows) (map.get(r.questionId) ?? map.set(r.questionId, []).get(r.questionId)!).push(r);
  return map;
};

/** Every version of a question (all rows sharing root_question_id), oldest first. */
export const findVersions = (rootQuestionId: string) =>
  Question.findAll({
    where: { rootQuestionId },
    attributes: ['id', 'version', 'status', 'retiredReason', 'createdAt'],
    order: [['version', 'ASC']],
  });

/** Filters for listQuestions (all optional, combined with AND). */
export interface ListFilters {
  subtopicIds?: string[];
  language?: Language;
  difficulty?: number;
  status?: QuestionStatus;
  source?: QuestionSource;
  adminVerified?: boolean;
  createdBy?: string;
  createdFrom?: string;
  createdTo?: string;
  hasOpenReports?: boolean;
  q?: string;
}

const escapeLike = (s: string) => s.replace(/[\\%_]/g, (m) => `\\${m}`);

/** Bank search (US-3.3). Keyset on (created_at DESC, id DESC); fetches limit + 1. */
export const listQuestions = (
  ctx: Ctx,
  opts: { seeAll: boolean },
  f: ListFilters,
  limit: number,
  after: { c: string; i: string } | null,
) => {
  const and: WhereOptions[] = [scopeWhere(ctx)];
  if (!opts.seeAll) and.push({ [Op.or]: [{ status: 'published' }, { createdBy: ctx.userId }] });
  if (f.subtopicIds) and.push({ subtopicId: f.subtopicIds });
  if (f.language) and.push({ language: f.language });
  if (f.difficulty) and.push({ difficulty: f.difficulty });
  if (f.status) and.push({ status: f.status });
  if (f.source) and.push({ source: f.source });
  if (f.adminVerified !== undefined) and.push({ adminVerified: f.adminVerified });
  if (f.createdBy) and.push({ createdBy: f.createdBy });
  if (f.createdFrom) and.push({ createdAt: { [Op.gte]: f.createdFrom } });
  if (f.createdTo) and.push({ createdAt: { [Op.lte]: f.createdTo } });
  if (f.q) and.push({ stem: { [Op.iLike]: `%${escapeLike(f.q)}%` } }); // q_stem_trgm (GIN) serves ILIKE
  if (f.hasOpenReports !== undefined) {
    and.push(
      sequelize.literal(
        `${f.hasOpenReports ? '' : 'NOT '}EXISTS (SELECT 1 FROM question_reports r
           WHERE r.question_id = "Question"."id" AND r.status = 'open')`,
      ),
    );
  }
  if (after) {
    and.push({
      [Op.or]: [{ createdAt: { [Op.lt]: after.c } }, { createdAt: after.c, id: { [Op.lt]: after.i } }],
    });
  }
  return Question.findAll({
    where: { [Op.and]: and },
    order: [
      ['createdAt', 'DESC'],
      ['id', 'DESC'],
    ],
    limit: limit + 1,
  });
};

/** Bucket health (spec §7.2): counts per language × difficulty × status in scope. */
export const bucketCounts = (ctx: Ctx, subtopicId: string) =>
  sequelize.query<{ language: Language; difficulty: number; status: QuestionStatus; n: number }>(
    `SELECT language, difficulty, status, CAST(count(*) AS int) AS n
       FROM questions
      WHERE subtopic_id = :subtopicId AND (owner_tenant_id IS NULL OR owner_tenant_id = :tenantId)
      GROUP BY language, difficulty, status`,
    { replacements: { subtopicId, tenantId: ctx.tenantId }, type: QueryTypes.SELECT },
  );

/**
 * Review queue (spec §7.4): needs_review, or reported (≥ 3 open reports, or any open
 * wrong_answer report by a teacher/admin). Reads users.role for the reporter: a deliberate,
 * read-only join (the report table has no reporter role).
 */
export const listReviewQueue = (
  ctx: Ctx,
  reason: 'needs_review' | 'reported' | 'auto_flagged' | undefined,
  limit: number,
  after: { c: string; i: string } | null,
) =>
  sequelize.query<{ id: string; needs_review: boolean; reported: boolean; created_at: Date }>(
    `SELECT * FROM (
       SELECT q.id, q.created_at,
              (q.status = 'needs_review') AS needs_review,
              (COALESCE(r.open_count, 0) >= 3 OR COALESCE(r.staff_wrong, 0) > 0) AS reported
         FROM questions q
         LEFT JOIN LATERAL (
              SELECT count(*) AS open_count,
                     count(*) FILTER (WHERE rep.reason = 'wrong_answer'
                                        AND u.role IN ('teacher','content_admin','super_admin')) AS staff_wrong
                FROM question_reports rep JOIN users u ON u.id = rep.reported_by
               WHERE rep.question_id = q.id AND rep.status = 'open') r ON true
        WHERE (q.owner_tenant_id IS NULL OR q.owner_tenant_id = :tenantId)
          AND q.status NOT IN ('rejected', 'retired')
     ) x
     WHERE (x.needs_review OR x.reported)
       ${reason === 'needs_review' ? 'AND x.needs_review' : ''}
       ${reason === 'reported' ? 'AND x.reported' : ''}
       ${reason === 'auto_flagged' ? 'AND false' : ''}
       ${after ? 'AND (x.created_at < :c OR (x.created_at = :c AND x.id < :i))' : ''}
     ORDER BY x.created_at DESC, x.id DESC
     LIMIT :limit`,
    {
      replacements: { tenantId: ctx.tenantId, limit: limit + 1, c: after?.c ?? null, i: after?.i ?? null },
      type: QueryTypes.SELECT,
    },
  );

// ---------------------------------------------------------------- AI pipeline (system, no ctx)
/** Published questions in a bucket: shared bank + (optionally) one tenant's own. */
export const countPublishedSystem = async (
  b: { subtopicId: string; language: Language; difficulty: number },
  tenantId: string | null,
) =>
  Question.count({
    where: {
      subtopicId: b.subtopicId,
      language: b.language,
      difficulty: b.difficulty,
      status: 'published',
      [Op.or]: [{ ownerTenantId: null }, ...(tenantId ? [{ ownerTenantId: tenantId }] : [])],
    },
  });

/** Newest live stems in a bucket of the shared bank (for the AI avoid-list). */
export const recentStemsSystem = async (
  b: { subtopicId: string; language: Language; difficulty: number },
  limit: number,
) =>
  (
    await Question.findAll({
      where: {
        subtopicId: b.subtopicId,
        language: b.language,
        difficulty: b.difficulty,
        ownerTenantId: null,
        status: { [Op.notIn]: ['rejected', 'retired'] },
      },
      attributes: ['stem'],
      order: [['createdAt', 'DESC']],
      limit,
    })
  ).map((q) => q.stem);

/**
 * System-only: store a question's embedding (pgvector text form '[…]').
 * Raw SQL because the column is a pgvector type that Sequelize does not know; the text is cast
 * to `vector` inside Postgres. No tenant filter: only AI pipeline code calls this.
 */
export const setEmbeddingSystem = (id: string, vector: string) =>
  sequelize.query('UPDATE questions SET embedding = CAST(:vector AS vector) WHERE id = :id', {
    replacements: { id, vector },
  });

/**
 * System-only: nearest live questions by cosine similarity (1 = identical) in one subtopic +
 * language. Exact scan on purpose: a bucket is small (hundreds of rows) and the HNSW index
 * post-filters by subtopic, so it can return too few rows; `+ 0` keeps the planner off it.
 * `sharedOrTenant`: limit to the shared bank plus that tenant (undefined = every tenant).
 *
 * How it works:
 * - `<=>` is pgvector's cosine DISTANCE (0 = same direction, up to 2 = opposite), so
 *   similarity = 1 - distance.
 * - Ordering by `distance + 0` instead of the plain distance means the ORDER BY no longer
 *   matches the index expression, so Postgres cannot use the HNSW index and does an exact scan
 *   over the rows the WHERE clause selected. Exact results matter for duplicate detection.
 * - "live" = not rejected / retired, and only rows that already have an embedding.
 * - `sharedOrTenant` null → shared bank only; a tenant id → shared bank + that tenant.
 * Input `vector` is pgvector text '[…]'. Returns up to `limit` rows { id, similarity },
 * most similar first (pg may return similarity as a string; callers convert with Number).
 */
export const nearestSystem = (
  where: { subtopicId: string; language: Language; excludeId?: string; sharedOrTenant?: string | null },
  vector: string,
  limit: number,
) => {
  const clauses = [
    'subtopic_id = :subtopicId',
    'language = :language',
    "status NOT IN ('rejected', 'retired')",
    'embedding IS NOT NULL',
  ];
  if (where.excludeId) clauses.push('id <> :excludeId');
  if (where.sharedOrTenant !== undefined) {
    clauses.push(
      where.sharedOrTenant
        ? '(owner_tenant_id IS NULL OR owner_tenant_id = :tenantId)'
        : 'owner_tenant_id IS NULL',
    );
  }
  return sequelize.query<{ id: string; similarity: number }>(
    `SELECT id, 1 - (embedding <=> CAST(:vector AS vector)) AS similarity
       FROM questions
      WHERE ${clauses.join(' AND ')}
      ORDER BY (embedding <=> CAST(:vector AS vector)) + 0
      LIMIT :limit`,
    {
      replacements: {
        vector,
        limit,
        subtopicId: where.subtopicId,
        language: where.language,
        excludeId: where.excludeId ?? null,
        tenantId: where.sharedOrTenant ?? null,
      },
      type: QueryTypes.SELECT,
    },
  );
};

/**
 * System-only: a question's stored embedding as pgvector text, or null.
 * `::text` returns the '[…]' form, which can be passed straight back into nearestSystem.
 * (The model's default scope leaves `embedding` out, so it is read with raw SQL.)
 */
export const embeddingOfSystem = async (id: string) => {
  const rows = await sequelize.query<{ embedding: string | null }>(
    'SELECT embedding::text AS embedding FROM questions WHERE id = :id',
    { replacements: { id }, type: QueryTypes.SELECT },
  );
  return rows[0]?.embedding ?? null;
};

/**
 * System-only: live questions that never got a real AI verification: verified by the S1 stub
 * (`verification.skipped`), or stuck in `generated` since before `stuckBefore` (lost queue job).
 * Oldest first, at most `limit` ids. Used by the verification backfill.
 */
export const unverifiedSystem = async (stuckBefore: Date, limit: number) =>
  (
    await sequelize.query<{ id: string }>(
      `SELECT id FROM questions
        WHERE status NOT IN ('rejected', 'retired')
          AND ((verification->>'skipped') = 'true'
               OR (status = 'generated' AND created_at < :stuckBefore))
        ORDER BY created_at ASC
        LIMIT :limit`,
      { replacements: { stuckBefore, limit }, type: QueryTypes.SELECT },
    )
  ).map((r) => r.id);

/**
 * System-only: ids of a generation job's questions in one status (resume after a crash).
 * Oldest first. The partial index q_generation_job_idx (generation_job_id, status) in
 * bootstrap.sql exists for this lookup.
 */
export const idsByJobSystem = async (jobId: string, status: QuestionStatus) =>
  (
    await Question.findAll({
      where: { generationJobId: jobId, status },
      attributes: ['id'],
      order: [['createdAt', 'ASC']],
    })
  ).map((q) => q.id);

/**
 * System-only: how many questions a generation job has saved, and how many of them the
 * verifier flagged (its answer did not match the key, or verification failed). Counts every
 * status, because a reviewer may already have published or rejected some of them.
 * Used to rebuild a job's counters after a crash (the DB is the truth, not the job row).
 */
export const jobStatsSystem = async (jobId: string) => {
  const [row] = await sequelize.query<{ total: string; flagged: string }>(
    `SELECT COUNT(*) AS total,
            COUNT(*) FILTER (WHERE status = 'needs_review' OR (verification->>'match') = 'false') AS flagged
       FROM questions
      WHERE generation_job_id = :jobId`,
    { replacements: { jobId }, type: QueryTypes.SELECT },
  );
  return { total: Number(row?.total ?? 0), flagged: Number(row?.flagged ?? 0) };
};

// ---------------------------------------------------------------- reviews / reports
export const addReview = (
  data: { questionId: string; reviewerId: string; action: QuestionReview['action']; comment?: string | null },
  t: Transaction,
) => QuestionReview.create({ ...data, comment: data.comment ?? null }, { transaction: t });

/** Latest review actions of a question, newest first. */
export const findReviews = (questionId: string, limit = 20) =>
  QuestionReview.findAll({ where: { questionId }, order: [['createdAt', 'DESC']], limit });

/** Open report count per question, in one query: Map questionId → count. */
export const openReportCounts = async (questionIds: string[]) => {
  const map = new Map<string, number>();
  if (!questionIds.length) return map;
  const rows = await sequelize.query<{ question_id: string; n: number }>(
    `SELECT question_id, CAST(count(*) AS int) AS n FROM question_reports
      WHERE status = 'open' AND question_id IN (:ids) GROUP BY question_id`,
    { replacements: { ids: questionIds }, type: QueryTypes.SELECT },
  );
  for (const r of rows) map.set(r.question_id, r.n);
  return map;
};

/** This user's open report on this question, if any (one open report per user). */
export const findOpenReportBy = (questionId: string, userId: string, t?: Transaction) =>
  QuestionReport.findOne({ where: { questionId, reportedBy: userId, status: 'open' }, transaction: t });

/** Insert a report (status open). */
export const createReport = (data: CreationAttributes<QuestionReport>, t: Transaction) =>
  QuestionReport.create(data, { transaction: t });

/** A report by id (row-locked when inside a transaction). */
export const findReportById = (id: string, t?: Transaction) =>
  QuestionReport.findByPk(id, { transaction: t, ...(t ? { lock: t.LOCK.UPDATE } : {}) });

/** Close all open reports of a question (e.g. when it is retired). Returns how many. */
export const resolveOpenReports = async (questionId: string, resolvedBy: string, t: Transaction) => {
  const [n] = await QuestionReport.update(
    { status: 'resolved', resolvedBy },
    { where: { questionId, status: 'open' }, transaction: t },
  );
  return n;
};
