import { UniqueConstraintError, type Transaction } from 'sequelize';
import { sequelize } from '../../config/db.config';
import { logger } from '../../config/logger';
import { contentHash, sanitizeMd } from '../../content';
import type { Ctx } from '../../shared/ctx';
import { DIFFICULTIES, QUESTION_STATUSES, type Language, type QuestionStatus } from '../../shared/enums';
import { AppError, conflict, ErrorCode, forbidden, notFound, validationFailed } from '../../shared/errors';
import { newId } from '../../shared/ids';
import { decodeCursor, encodeCursor, type Page } from '../../shared/pagination';
import { can } from '../../shared/permissions';
import { audit } from '../admin/audit.service';
import * as generation from '../generation/service';
import * as identity from '../identity/service';
import * as taxonomy from '../taxonomy/service';
import { contentDiff, contentOf, recordEvent, REVIEW_EVENT, type ContentSnapshot } from './events';
import type { Question } from './models/question.model';
import type { QuestionOption } from './models/questionOption.model';
import * as repo from './repo';
import {
  canSee,
  canWrite,
  decideReview,
  highlightRanges,
  inScope,
  isAdmin,
  ownerFor,
  type Actor,
} from './rules';
import type {
  BulkReviewBody,
  CreateQuestionBody,
  CreateReportBody,
  ListQuestionsQuery,
  QuestionDetailDto,
  QuestionEventDto,
  QuestionHistoryDto,
  QuestionSummaryDto,
  ReportDto,
  ResolveReportBody,
  ReviewBody,
  ReviewQueueQuery,
  UpdateQuestionBody,
} from './schemas';

/**
 * Question bank service (US-3.1–3.5, spec §5.3/§6.7/§7, BE-plan S1).
 * Access rules live in ./rules.ts; this file applies them and does the I/O.
 */

type OptionInput = CreateQuestionBody['options'][number];
interface ContentInput {
  subtopicId: string;
  language: Language;
  stem: string;
  explanation: string;
  options: OptionInput[];
}

// ---------------------------------------------------------------- helpers
const actorOf = async (ctx: Ctx): Promise<Actor> => ({
  userId: ctx.userId,
  tenantId: ctx.tenantId,
  role: ctx.role,
  isPlatform: await identity.isPlatformTenant(ctx.tenantId),
});

const bucketOf = (q: Pick<Question, 'subtopicId' | 'language' | 'difficulty'>) => ({
  subtopicId: q.subtopicId,
  language: q.language,
  difficulty: q.difficulty,
});

const toOptionDto = (o: QuestionOption) => ({
  id: o.id,
  canonicalPos: o.canonicalPos,
  content: o.content,
  isCorrect: o.isCorrect,
  rationale: o.rationale ?? null,
});

const toSummary = (
  q: Question,
  options: QuestionOption[],
  openReports: number,
  search?: string,
  names: Map<string, string> = new Map(),
): QuestionSummaryDto => ({
  id: q.id,
  ownerTenantId: q.ownerTenantId ?? null,
  subtopicId: q.subtopicId,
  language: q.language,
  difficulty: q.difficulty,
  bloomLevel: q.bloomLevel ?? null,
  stem: q.stem,
  stemHighlights: search ? highlightRanges(q.stem, search) : [],
  options: options.map(toOptionDto),
  source: q.source,
  status: q.status,
  adminVerified: q.adminVerified,
  verifiedVia: q.verifiedVia ?? null,
  verifiedModel: q.verifiedModel ?? null,
  approvedBy: q.approvedBy ?? null,
  approvedByName: q.approvedBy ? (names.get(q.approvedBy) ?? null) : null,
  version: q.version,
  tags: q.tags ?? [],
  createdBy: q.createdBy ?? null,
  openReportCount: openReports,
  usageCount: null,
  pValue: null,
  createdAt: q.createdAt.toISOString(),
});

/** Summaries for many questions with batched option, report-count and approver-name loading (no N+1). */
const summarize = async (questions: Question[], search?: string) => {
  const ids = questions.map((q) => q.id);
  const approvers = questions.map((q) => q.approvedBy).filter((x): x is string => !!x);
  const [options, reports, names] = await Promise.all([
    repo.findOptions(ids),
    repo.openReportCounts(ids),
    approvers.length ? identity.getUserNames(approvers) : Promise.resolve(new Map<string, string>()),
  ]);
  return questions.map((q) => toSummary(q, options.get(q.id) ?? [], reports.get(q.id) ?? 0, search, names));
};

/** Audit-friendly snapshot (no options content, to keep audit rows small). */
const snapshot = (q: Question) => ({
  id: q.id,
  status: q.status,
  version: q.version,
  subtopicId: q.subtopicId,
  language: q.language,
  difficulty: q.difficulty,
  contentHash: q.contentHash,
  adminVerified: q.adminVerified,
  retiredReason: q.retiredReason ?? null,
});

/** The parts of a verification JSON worth showing in the history (not near-duplicate lists). */
const verificationSummary = (v: Record<string, unknown>) => ({
  model: v.model ?? null,
  chosenIndex: v.chosenIndex ?? null,
  keyIndex: v.keyIndex ?? null,
  match: v.match ?? null,
  confidence: v.confidence ?? null,
  issues: Array.isArray(v.issues) ? v.issues : [],
});

/** Load a question the actor may see, else 404 (never reveal other schools' questions). */
const loadVisible = async (actor: Actor, id: string, t?: Transaction, lock = false) => {
  const q = await repo.findById(id, t, lock);
  if (!q || !canSee(q, actor)) throw notFound('Question not found');
  return q;
};

const loadWritable = async (actor: Actor, id: string, t: Transaction) => {
  const q = await loadVisible(actor, id, t, true);
  if (!canWrite(q, actor)) throw forbidden('This question belongs to the shared bank or another school');
  return q;
};

/** Sanitize + static checks (spec §6.6) + subtopic/language rules. Returns clean content and its hash. */
const prepareContent = async (input: ContentInput) => {
  const subtopic = await taxonomy.assertActiveSubtopic(input.subtopicId);
  if (!subtopic.languages.includes(input.language)) {
    throw validationFailed(`This subtopic does not allow language "${input.language}"`, {
      field: 'language',
    });
  }
  const clean = {
    stem: sanitizeMd(input.stem),
    explanation: sanitizeMd(input.explanation),
    options: input.options.map((o) => ({
      content: sanitizeMd(o.content),
      isCorrect: o.isCorrect,
      rationale: o.rationale ? sanitizeMd(o.rationale) : null,
    })),
  };
  const checks = generation.staticChecks({ language: input.language, ...clean });
  if (!checks.ok) throw validationFailed('The question did not pass the content checks', checks.errors);
  return {
    ...clean,
    contentHash: contentHash(
      clean.stem,
      clean.options.map((o) => o.content),
    ),
  };
};

/** 409 if a live question already has this hash. Reveals its id only if the actor can see it. */
const assertNotDuplicate = async (
  actor: Actor,
  hash: string,
  excludeId: string | undefined,
  t: Transaction,
) => {
  const dup = await repo.findLiveByHash(hash, excludeId, t);
  if (dup) {
    throw conflict(
      'An identical question already exists',
      canSee(dup, actor) ? { duplicateOf: dup.id } : undefined,
    );
  }
};

const optionRows = (
  questionId: string,
  options: { content: string; isCorrect: boolean; rationale: string | null }[],
) =>
  options.map((o, i) => ({
    questionId,
    canonicalPos: i,
    content: o.content,
    isCorrect: o.isCorrect,
    rationale: o.rationale,
  }));

const afterCommit = (fn: () => Promise<void>) =>
  fn().catch((err: Error) => logger.error('[questionbank] post-commit step failed', { error: err.message }));

// ---------------------------------------------------------------- read
export const getQuestion = async (ctx: Ctx, id: string): Promise<QuestionDetailDto> => {
  const actor = await actorOf(ctx);
  const q = await loadVisible(actor, id);
  const [[summary], versions, reviews, near] = await Promise.all([
    summarize([q]),
    repo.findVersions(q.rootQuestionId ?? q.id),
    repo.findReviews(q.id),
    // findSimilar returns every live question in scope, incl. other teachers' drafts, so ask for
    // more than needed and keep only those this viewer may see (spec §7.3 "top-3 similar").
    findSimilar(q.id, SIMILAR_LOOKAHEAD),
  ]);
  const similar = near
    .filter((s) =>
      canSee(
        {
          status: s.status,
          createdBy: s.createdBy,
          ownerTenantId: s.ownerTenantId,
          retiredReason: null,
          adminVerified: s.adminVerified,
        },
        actor,
      ),
    )
    .slice(0, SIMILAR_SHOWN);
  return {
    ...summary!,
    explanation: q.explanation,
    contentFormat: q.contentFormat,
    rootQuestionId: q.rootQuestionId ?? null,
    previousVersionId: q.previousVersionId ?? null,
    contentHash: q.contentHash,
    verification: q.verification ?? null,
    aiModel: q.aiModel ?? null,
    approvedAt: q.approvedAt ? q.approvedAt.toISOString() : null,
    retiredReason: q.retiredReason ?? null,
    updatedAt: q.updatedAt.toISOString(),
    // other versions may be invisible to a teacher (e.g. someone else's retired draft): filter
    versions: versions
      .filter((v) => v.id === q.id || isAdmin(actor) || v.status === 'published' || v.status === 'retired')
      .map((v) => ({
        id: v.id,
        version: v.version,
        status: v.status,
        retiredReason: v.retiredReason ?? null,
        createdAt: v.createdAt.toISOString(),
      })),
    reviews: reviews.map((r) => ({
      action: r.action,
      reviewerId: r.reviewerId,
      comment: r.comment ?? null,
      createdAt: r.createdAt.toISOString(),
    })),
    stats: { usageCount: null, pValue: null },
    similar,
  };
};

/**
 * GET /questions/:id/history: the lifecycle of a question across all its versions, oldest first.
 * Same visibility as the detail. Non-admins only see events of versions they may see (as in
 * `versions` above) and do not see who reported a question unless it was them.
 */
export const getHistory = async (ctx: Ctx, id: string): Promise<QuestionHistoryDto> => {
  const actor = await actorOf(ctx);
  const q = await loadVisible(actor, id);
  const root = q.rootQuestionId ?? q.id;
  const [events, versions] = await Promise.all([repo.findEventsByRoot(root), repo.findVersions(root)]);
  const admin = isAdmin(actor);
  const versionOf = new Map(versions.map((v) => [v.id, v]));
  const visible = events.filter((e) => {
    if (admin || e.questionId === q.id) return true;
    const v = versionOf.get(e.questionId);
    return !!v && (v.status === 'published' || v.status === 'retired');
  });
  const hidden = (e: (typeof visible)[number]) =>
    !admin && e.event === 'reported' && e.actorId !== ctx.userId;
  const actorIds = [...new Set(visible.filter((e) => e.actorId && !hidden(e)).map((e) => e.actorId!))];
  const names = actorIds.length ? await identity.getUserNames(actorIds) : new Map<string, string>();
  const items: QuestionEventDto[] = visible.map((e) => {
    const mask = hidden(e);
    return {
      id: String(e.id),
      questionId: e.questionId,
      version: versionOf.get(e.questionId)?.version ?? null,
      event: e.event,
      actorId: mask ? null : e.actorId,
      actorName: mask || !e.actorId ? null : (names.get(e.actorId) ?? null),
      actorKind: e.actorKind,
      fromStatus: e.fromStatus,
      toStatus: e.toStatus,
      comment: e.comment,
      meta: e.meta,
      createdAt: e.createdAt.toISOString(),
    };
  });
  return { items };
};

/** How many similar questions the detail shows, and how many are fetched before the visibility filter. */
const SIMILAR_SHOWN = 3;
const SIMILAR_LOOKAHEAD = 10;

/** GET /questions: bank search with filters, highlights and cursor paging (scope + visibility applied). */
export const listQuestions = async (
  ctx: Ctx,
  query: ListQuestionsQuery,
): Promise<Page<QuestionSummaryDto>> => {
  const actor = await actorOf(ctx);
  let subtopicIds: string[] | undefined;
  if (query.taxonomyNodeId) {
    subtopicIds = await taxonomy.subtopicIdsUnder(query.taxonomyNodeId);
    if (!subtopicIds.length) return { items: [], nextCursor: null };
  }
  const after = decodeCursor<{ c: string; i: string }>(query.cursor);
  const rows = await repo.listQuestions(
    ctx,
    { seeAll: isAdmin(actor) },
    {
      subtopicIds,
      language: query.language,
      difficulty: query.difficulty,
      status: query.status,
      source: query.source,
      adminVerified: query.adminVerified,
      createdBy: query.createdBy === 'me' ? ctx.userId : query.createdBy,
      createdFrom: query.createdFrom,
      createdTo: query.createdTo,
      hasOpenReports: query.hasOpenReports,
      q: query.q,
    },
    query.limit,
    after,
  );
  const page = rows.slice(0, query.limit);
  const last = page[page.length - 1];
  return {
    items: await summarize(page, query.q),
    nextCursor:
      rows.length > query.limit && last
        ? encodeCursor({ c: last.createdAt.toISOString(), i: last.id })
        : null,
  };
};

// ---------------------------------------------------------------- author
export const createQuestion = async (ctx: Ctx, body: CreateQuestionBody): Promise<QuestionDetailDto> => {
  const actor = await actorOf(ctx);
  const content = await prepareContent(body);
  const id = newId();

  await sequelize.transaction(async (t) => {
    await assertNotDuplicate(actor, content.contentHash, undefined, t);
    const q = await repo.createQuestion(
      {
        id,
        rootQuestionId: id,
        ownerTenantId: ownerFor(actor),
        subtopicId: body.subtopicId,
        language: body.language,
        difficulty: body.difficulty,
        bloomLevel: body.bloomLevel ?? null,
        stem: content.stem,
        explanation: content.explanation,
        source: 'teacher',
        status: 'generated',
        contentHash: content.contentHash,
        tags: body.tags ?? [],
        createdBy: ctx.userId,
      },
      t,
    );
    await repo.createOptions(optionRows(id, content.options), t);
    await audit.record(ctx, 'question.create', 'question', id, null, snapshot(q), { transaction: t });
    await recordEvent(ctx, q, 'created', { to: q.status }, t);
  });

  await generation.enqueueVerification(id);
  return getQuestion(ctx, id);
};

const CONTENT_KEYS = ['subtopicId', 'language', 'difficulty', 'stem', 'explanation', 'options'] as const;

/**
 * PATCH /questions/:id
 * - unpublished: edited in place (teachers: own only); content edits go back to generated → verification
 * - published: content edits create version n+1 (question.edit_published); old row → retired 'superseded'
 *   (spec §5.3 immutability rule); tags / bloomLevel are edited in place
 * - retired: 409
 */
export const updateQuestion = async (
  ctx: Ctx,
  id: string,
  body: UpdateQuestionBody,
): Promise<QuestionDetailDto> => {
  const actor = await actorOf(ctx);
  const contentChanged = CONTENT_KEYS.some((k) => body[k] !== undefined);
  let resultId = id;
  let reverify = false;
  const buckets: ReturnType<typeof bucketOf>[] = [];

  await sequelize.transaction(async (t) => {
    const q = await loadWritable(actor, id, t);
    const before = snapshot(q);
    if (q.status === 'retired') throw conflict('This question is retired; restore it before editing');
    // options are updated in place below, so the same instances give the "after" content too
    const current = (await repo.findOptions([q.id], t)).get(q.id) ?? [];
    const beforeContent = contentOf(q, current);

    const published = q.status === 'published';
    if (published && !can(ctx.role, 'question.edit_published')) {
      throw forbidden('Only content admins can edit published questions');
    }
    if (!published && !isAdmin(actor) && q.createdBy !== ctx.userId) {
      throw forbidden('Teachers can only edit their own questions');
    }

    const meta = {
      ...(body.tags !== undefined ? { tags: body.tags } : {}),
      ...(body.bloomLevel !== undefined ? { bloomLevel: body.bloomLevel } : {}),
    };

    if (!contentChanged) {
      await q.update(meta, { transaction: t });
    } else {
      const merged: ContentInput & { difficulty: number } = {
        subtopicId: body.subtopicId ?? q.subtopicId,
        language: body.language ?? q.language,
        difficulty: body.difficulty ?? q.difficulty,
        stem: body.stem ?? q.stem,
        explanation: body.explanation ?? q.explanation,
        options:
          body.options ??
          current.map((o) => ({
            content: o.content,
            isCorrect: o.isCorrect,
            rationale: o.rationale ?? null,
          })),
      };
      const content = await prepareContent(merged);

      if (published) {
        // ---- new version
        await q.update({ status: 'retired', retiredReason: 'superseded' }, { transaction: t });
        await assertNotDuplicate(actor, content.contentHash, q.id, t);
        resultId = newId();
        const v2 = await repo.createQuestion(
          {
            id: resultId,
            ownerTenantId: q.ownerTenantId,
            subtopicId: merged.subtopicId,
            language: merged.language,
            difficulty: merged.difficulty,
            bloomLevel: body.bloomLevel !== undefined ? body.bloomLevel : q.bloomLevel,
            stem: content.stem,
            explanation: content.explanation,
            source: q.source,
            status: 'published',
            adminVerified: false,
            version: q.version + 1,
            rootQuestionId: q.rootQuestionId ?? q.id,
            previousVersionId: q.id,
            contentHash: content.contentHash,
            generationJobId: q.generationJobId,
            aiModel: q.aiModel,
            tags: body.tags ?? q.tags,
            createdBy: ctx.userId,
            approvedBy: ctx.userId,
            approvedAt: new Date(),
            verifiedVia: 'human',
            verifiedModel: null,
          },
          t,
        );
        await repo.createOptions(optionRows(resultId, content.options), t);
        await repo.addReview(
          {
            questionId: q.id,
            reviewerId: ctx.userId,
            action: 'edit',
            comment: `Superseded by version ${v2.version}`,
          },
          t,
        );
        await repo.addReview(
          { questionId: resultId, reviewerId: ctx.userId, action: 'edit', comment: `New version of ${q.id}` },
          t,
        );
        await audit.record(ctx, 'question.new_version', 'question', resultId, before, snapshot(v2), {
          transaction: t,
        });
        const afterContent: ContentSnapshot = {
          subtopicId: v2.subtopicId,
          language: v2.language,
          difficulty: v2.difficulty,
          bloomLevel: v2.bloomLevel ?? null,
          stem: v2.stem,
          explanation: v2.explanation,
          tags: [...(v2.tags ?? [])],
          options: content.options,
        };
        await recordEvent(
          ctx,
          v2,
          'new_version',
          {
            from: 'published',
            to: v2.status,
            meta: {
              fromVersion: q.version,
              toVersion: v2.version,
              previousQuestionId: q.id,
              changes: contentDiff(beforeContent, afterContent),
            },
          },
          t,
        );
        buckets.push(bucketOf(q), bucketOf(v2));
        return;
      }

      // ---- unpublished: in place, back to verification
      await assertNotDuplicate(actor, content.contentHash, q.id, t);
      await q.update(
        {
          ...meta,
          subtopicId: merged.subtopicId,
          language: merged.language,
          difficulty: merged.difficulty,
          stem: content.stem,
          explanation: content.explanation,
          contentHash: content.contentHash,
          status: 'generated',
          verification: null,
          approvedBy: null,
          approvedAt: null,
          verifiedVia: null,
          verifiedModel: null,
        },
        { transaction: t },
      );
      for (const [i, o] of current.entries()) {
        const next = content.options[i]!;
        await o.update(
          { content: next.content, isCorrect: next.isCorrect, rationale: next.rationale },
          { transaction: t },
        );
      }
      reverify = true;
    }

    await repo.addReview({ questionId: q.id, reviewerId: ctx.userId, action: 'edit' }, t);
    await audit.record(ctx, 'question.update', 'question', q.id, before, snapshot(q), { transaction: t });
    await recordEvent(
      ctx,
      q,
      'edited',
      {
        from: before.status,
        to: q.status,
        meta: { changes: contentDiff(beforeContent, contentOf(q, current)) },
      },
      t,
    );
  });

  if (reverify) await generation.enqueueVerification(resultId);
  for (const b of buckets) await afterCommit(() => generation.invalidatePoolCache(b));
  return getQuestion(ctx, resultId);
};

// ---------------------------------------------------------------- review
const applyDecision = async (
  ctx: Ctx,
  actor: Actor,
  q: Question,
  action: ReviewBody['action'],
  comment: string | undefined,
  t: Transaction,
) => {
  const decision = decideReview(action, q, actor);
  if (!decision.ok) {
    throw decision.kind === 'forbidden' ? forbidden(decision.message) : conflict(decision.message);
  }
  const before = snapshot(q);
  const now = new Date();
  await q.update(
    {
      status: decision.to,
      ...(decision.adminVerified ? { adminVerified: true } : {}),
      // a manual approve / admin-verify makes it "human-verified" by this user (label + audit)
      ...(action === 'approve' || action === 'admin_verify'
        ? { approvedBy: ctx.userId, approvedAt: now, verifiedVia: 'human' as const, verifiedModel: null }
        : {}),
      ...(action === 'retire' ? { retiredReason: comment ?? null } : {}),
      ...(action === 'restore' ? { retiredReason: null } : {}),
    },
    { transaction: t },
  );
  const reportsResolved = action === 'retire' ? await repo.resolveOpenReports(q.id, ctx.userId, t) : 0;
  await repo.addReview({ questionId: q.id, reviewerId: ctx.userId, action, comment }, t);
  await audit.record(ctx, `question.${action}`, 'question', q.id, before, snapshot(q), { transaction: t });
  await recordEvent(
    ctx,
    q,
    REVIEW_EVENT[action],
    {
      from: before.status,
      to: q.status,
      comment: comment ?? null,
      meta: reportsResolved ? { reportsResolved } : null,
    },
    t,
  );
  return ['approve', 'retire', 'restore'].includes(action);
};

/** POST /questions/:id/review (spec §6.7). */
export const reviewQuestion = async (ctx: Ctx, id: string, body: ReviewBody): Promise<QuestionDetailDto> => {
  const actor = await actorOf(ctx);
  let bucket: ReturnType<typeof bucketOf> | null = null;
  await sequelize.transaction(async (t) => {
    const q = await loadWritable(actor, id, t);
    if (await applyDecision(ctx, actor, q, body.action, body.comment, t)) bucket = bucketOf(q);
  });
  if (bucket) await afterCommit(() => generation.invalidatePoolCache(bucket!));
  return getQuestion(ctx, id);
};

/** POST /questions/review/bulk: approve auto_verified questions only. */
export const bulkApprove = async (ctx: Ctx, body: BulkReviewBody) => {
  const actor = await actorOf(ctx);
  const approved: string[] = [];
  const skipped: { id: string; reason: string }[] = [];
  const buckets: ReturnType<typeof bucketOf>[] = [];

  await sequelize.transaction(async (t) => {
    for (const id of [...new Set(body.ids)]) {
      const q = await repo.findById(id, t, true);
      if (!q || !canSee(q, actor)) skipped.push({ id, reason: 'not found' });
      else if (!canWrite(q, actor)) skipped.push({ id, reason: 'not allowed' });
      else if (q.status !== 'auto_verified') skipped.push({ id, reason: `status is ${q.status}` });
      else {
        await applyDecision(ctx, actor, q, 'approve', body.comment, t);
        approved.push(id);
        buckets.push(bucketOf(q));
      }
    }
  });
  for (const b of buckets) await afterCommit(() => generation.invalidatePoolCache(b));
  return { approved, skipped };
};

// ---------------------------------------------------------------- reports
const toReportDto = (r: {
  id: string;
  questionId: string;
  reportedBy: string;
  reason: ReportDto['reason'];
  details?: string | null;
  status: ReportDto['status'];
  resolvedBy?: string | null;
  createdAt: Date;
}): ReportDto => ({
  id: r.id,
  questionId: r.questionId,
  reportedBy: r.reportedBy,
  reason: r.reason,
  details: r.details ?? null,
  status: r.status,
  resolvedBy: r.resolvedBy ?? null,
  createdAt: r.createdAt.toISOString(),
});

/** POST /questions/:id/reports (US-3.5). Students may report published questions in their scope. */
export const createReport = async (ctx: Ctx, id: string, body: CreateReportBody): Promise<ReportDto> => {
  const actor = await actorOf(ctx);
  const q = await repo.findById(id);
  const visible =
    q && (q.status === 'published' ? inScope(q, actor) : ctx.role !== 'student' && canSee(q, actor));
  if (!q || !visible) throw notFound('Question not found');

  return sequelize.transaction(async (t) => {
    if (await repo.findOpenReportBy(id, ctx.userId, t)) {
      throw conflict('You already have an open report for this question');
    }
    const report = await repo.createReport(
      { questionId: id, reportedBy: ctx.userId, reason: body.reason, details: body.details ?? null },
      t,
    );
    await audit.record(
      ctx,
      'question.report',
      'question',
      id,
      null,
      { reportId: report.id, reason: body.reason },
      { transaction: t },
    );
    await recordEvent(
      ctx,
      q,
      'reported',
      { comment: body.details ?? null, meta: { reportId: report.id, reason: body.reason } },
      t,
    );
    return toReportDto(report);
  });
};

/** PATCH /questions/reports/:id: resolve or dismiss (content admins). */
export const resolveReport = async (
  ctx: Ctx,
  reportId: string,
  body: ResolveReportBody,
): Promise<ReportDto> => {
  const actor = await actorOf(ctx);
  return sequelize.transaction(async (t) => {
    const report = await repo.findReportById(reportId, t);
    if (!report) throw notFound('Report not found');
    const q = await repo.findById(report.questionId, t);
    if (!q || !inScope(q, actor)) throw notFound('Report not found');
    if (!canWrite(q, actor)) throw forbidden('This question belongs to the shared bank or another school');
    if (report.status !== 'open') throw conflict(`This report is already ${report.status}`);

    await report.update(
      { status: body.status, resolvedBy: ctx.userId, resolvedAt: new Date() },
      { transaction: t },
    );
    await audit.record(
      ctx,
      `question.report_${body.status}`,
      'question_report',
      report.id,
      { status: 'open' },
      { status: body.status, comment: body.comment ?? null },
      { transaction: t },
    );
    await recordEvent(
      ctx,
      q,
      body.status === 'resolved' ? 'report_resolved' : 'report_dismissed',
      {
        comment: body.comment ?? null,
        meta: { reportId: report.id, reason: report.reason, reportedBy: report.reportedBy },
      },
      t,
    );
    // TODO(notifications): tell the reporter (US-3.5) once in-app notifications exist.
    return toReportDto(report);
  });
};

// ---------------------------------------------------------------- queue + bucket health
export const reviewQueue = async (ctx: Ctx, query: ReviewQueueQuery) => {
  const after = decodeCursor<{ c: string; i: string }>(query.cursor);
  const rows = await repo.listReviewQueue(ctx, query.reason, query.limit, after);
  const page = rows.slice(0, query.limit);
  const questions = new Map((await repo.findByIds(page.map((r) => r.id))).map((q) => [q.id, q]));
  const summaries = new Map(
    (await summarize(page.map((r) => questions.get(r.id)).filter((q): q is Question => !!q))).map((s) => [
      s.id,
      s,
    ]),
  );
  const rootOf = (id: string) => {
    const q = questions.get(id);
    return q ? (q.rootQuestionId ?? q.id) : id;
  };
  const latest = await repo.latestEventsByRoots([...new Set(page.map((r) => rootOf(r.id)))]);
  const actorIds = [...new Set([...latest.values()].map((e) => e.actor_id).filter((x): x is string => !!x))];
  const names = actorIds.length ? await identity.getUserNames(actorIds) : new Map<string, string>();
  const items = page
    .filter((r) => summaries.has(r.id))
    .map((r) => {
      const e = latest.get(rootOf(r.id));
      // reporters stay anonymous in the queue, as in the history for non-admins
      const showActor = e && e.actor_id && e.event !== 'reported';
      return {
        ...summaries.get(r.id)!,
        reasons: [
          ...(r.needs_review ? (['needs_review'] as const) : []),
          ...(r.teacher_submitted ? (['teacher_submitted'] as const) : []),
          ...(r.reported ? (['reported'] as const) : []),
        ],
        enteredQueueAt: new Date(r.entered_at).toISOString(),
        lastEvent: e
          ? {
              event: e.event,
              actorName: showActor ? (names.get(e.actor_id!) ?? null) : null,
              actorKind: e.actor_kind,
              createdAt: new Date(e.created_at).toISOString(),
            }
          : null,
      };
    });
  const last = page[page.length - 1];
  return {
    items,
    nextCursor: rows.length > query.limit && last ? encodeCursor({ c: last.entered_key, i: last.id }) : null,
  };
};

/** GET /buckets/:subtopicId/health: counts per language × difficulty × status. */
export const bucketHealth = async (ctx: Ctx, subtopicId: string) => {
  const subtopic = await taxonomy.getSubtopicContext(subtopicId);
  const counts = await repo.bucketCounts(ctx, subtopicId);
  const cells = (subtopic.languages as Language[]).flatMap((language) =>
    DIFFICULTIES.map((difficulty) => {
      const byStatus = Object.fromEntries(QUESTION_STATUSES.map((s) => [s, 0])) as Record<
        QuestionStatus,
        number
      >;
      for (const c of counts)
        if (c.language === language && c.difficulty === difficulty) byStatus[c.status] = c.n;
      return { language, difficulty, counts: byStatus, published: byStatus.published, target: null };
    }),
  );
  return { subtopicId, cells };
};

// ================================================================ exported for the AI developer
/** A "bucket" = one subtopic + language + difficulty (the unit the AI generates for). */
export interface BucketKey {
  subtopicId: string;
  language: Language;
  difficulty: number;
}

/** Published questions a tenant can draw from: shared bank + its own (tenantId null = shared only). */
export const countPublished = (bucket: BucketKey, tenantId: string | null) =>
  repo.countPublishedSystem(bucket, tenantId);

/** Recent live stems in a bucket, for the generation prompt's avoid-list (spec §6.5). */
export const listStemsForAvoid = (bucket: BucketKey, limit = 30) => repo.recentStemsSystem(bucket, limit);

/** One AI-generated question as passed to insertGeneratedBatch (already static-checked). */
export interface GeneratedItem extends BucketKey {
  stem: string;
  explanation: string;
  options: { content: string; isCorrect: boolean; rationale?: string | null }[];
  bloomLevel?: Question['bloomLevel'];
  tags?: string[];
  aiModel?: string | null;
}

/**
 * Insert one generated batch (spec §6.5) into the SHARED bank as status generated.
 * Exact duplicates (live in the bank, or repeated in the batch) are skipped, not errors.
 * The caller must already have run staticChecks on each item.
 */
export const insertGeneratedBatch = async (ctx: Ctx, jobId: string, items: GeneratedItem[]) => {
  const inserted: { index: number; id: string }[] = [];
  const skippedDuplicates: { index: number; duplicateOf: string | null }[] = [];
  const seen = new Map<string, number>();

  await sequelize.transaction(async (t) => {
    for (const [index, item] of items.entries()) {
      const stem = sanitizeMd(item.stem);
      const options = item.options.map((o) => ({
        content: sanitizeMd(o.content),
        isCorrect: o.isCorrect,
        rationale: o.rationale ? sanitizeMd(o.rationale) : null,
      }));
      const hash = contentHash(
        stem,
        options.map((o) => o.content),
      );
      if (seen.has(hash)) {
        skippedDuplicates.push({ index, duplicateOf: null });
        continue;
      }
      const dup = await repo.findLiveByHash(hash, undefined, t);
      if (dup) {
        skippedDuplicates.push({ index, duplicateOf: dup.id });
        continue;
      }
      const id = newId();
      try {
        // savepoint per item: a concurrent job inserting the same hash only skips this item
        await sequelize.transaction({ transaction: t }, async (sp) => {
          await repo.createQuestion(
            {
              id,
              rootQuestionId: id,
              ownerTenantId: null,
              subtopicId: item.subtopicId,
              language: item.language,
              difficulty: item.difficulty,
              bloomLevel: item.bloomLevel ?? null,
              stem,
              explanation: sanitizeMd(item.explanation),
              source: 'ai',
              status: 'generated',
              contentHash: hash,
              generationJobId: jobId,
              aiModel: item.aiModel ?? null,
              tags: item.tags ?? [],
              createdBy: ctx.userId,
            },
            sp,
          );
          await repo.createOptions(optionRows(id, options), sp);
          await recordEvent(
            ctx,
            { id, rootQuestionId: id, ownerTenantId: null },
            'generated',
            {
              to: 'generated',
              actorKind: 'ai',
              meta: { generationJobId: jobId, model: item.aiModel ?? null },
            },
            sp,
          );
        });
      } catch (err) {
        if (err instanceof UniqueConstraintError) {
          skippedDuplicates.push({ index, duplicateOf: null });
          continue;
        }
        throw err;
      }
      seen.set(hash, index);
      inserted.push({ index, id });
    }
    await audit.record(
      ctx,
      'question.generated_batch',
      'generation_job',
      jobId,
      null,
      { inserted: inserted.length, skippedDuplicates: skippedDuplicates.length },
      { transaction: t },
    );
  });
  return { inserted, skippedDuplicates };
};

/**
 * Store an AI verification result (spec §6.6). Moves the status only from `generated`
 * (to auto_verified / needs_review); for any other status the result is stored but the
 * status is left alone (e.g. a published new version re-checked later).
 */
export const setVerification = async (
  questionId: string,
  verification: Record<string, unknown>,
  status: Extract<QuestionStatus, 'auto_verified' | 'needs_review'>,
) => {
  await sequelize.transaction(async (t) => {
    const q = await repo.findById(questionId, t, true);
    if (!q) throw new AppError(404, ErrorCode.NOT_FOUND, 'Question not found');
    const before = snapshot(q);
    await q.update({ verification, ...(q.status === 'generated' ? { status } : {}) }, { transaction: t });
    await audit.record(null, 'question.verification', 'question', q.id, before, snapshot(q), {
      transaction: t,
    });
    await recordEvent(
      null,
      q,
      'ai_verified',
      { from: before.status, to: q.status, actorKind: 'ai', meta: verificationSummary(verification) },
      t,
    );
  });
};

/**
 * System-only (admin exact-N jobs): publish an `auto_verified` AI question straight away and label
 * it "AI-verified" by `verifierModel`. Returns false (and changes nothing) if the question is no
 * longer auto_verified, e.g. an admin already acted on it.
 */
export const publishAiVerified = async (questionId: string, verifierModel: string): Promise<boolean> => {
  let done = false;
  let bucket: ReturnType<typeof bucketOf> | null = null;
  await sequelize.transaction(async (t) => {
    const q = await repo.findById(questionId, t, true);
    if (!q || q.status !== 'auto_verified') return;
    const before = snapshot(q);
    await q.update(
      {
        status: 'published',
        verifiedVia: 'ai',
        verifiedModel: verifierModel,
        approvedBy: null,
        approvedAt: new Date(),
      },
      { transaction: t },
    );
    await audit.record(null, 'question.ai_publish', 'question', q.id, before, snapshot(q), {
      transaction: t,
    });
    await recordEvent(
      null,
      q,
      'ai_published',
      { from: before.status, to: q.status, actorKind: 'ai', meta: { model: verifierModel } },
      t,
    );
    bucket = bucketOf(q);
    done = true;
  });
  if (bucket) await afterCommit(() => generation.invalidatePoolCache(bucket!));
  return done;
};

/** System-only: a question's stored verification JSON, or null. */
export const getVerification = async (questionId: string) =>
  ((await repo.findById(questionId))?.verification ?? null) as Record<string, unknown> | null;

// ---- question papers (papers module) ----
/** Random published question ids for a paper row (shared bank + the tenant's own). */
export const pickForPaper = (bucket: BucketKey, tenantId: string, excludeIds: string[], n: number) =>
  repo.pickPublished(bucket, tenantId, excludeIds, n);

/** Which of these question ids are still published and usable by the tenant. */
export const stillPublished = (ids: string[], tenantId: string) => repo.stillPublished(ids, tenantId);

/** Question summaries (with answer key) by id, in the given order; missing ids are skipped. */
export const summariesByIds = async (ids: string[]): Promise<QuestionSummaryDto[]> => {
  const rows = await repo.findByIds(ids);
  const byId = new Map(rows.map((q) => [q.id, q]));
  return summarize(ids.map((id) => byId.get(id)).filter((q): q is Question => !!q));
};

/** Live question with this content hash, or null (system use: no scope applied). */
export const findByHash = async (hash: string) => {
  const q = await repo.findLiveByHash(hash);
  return q ? { id: q.id, status: q.status, ownerTenantId: q.ownerTenantId ?? null } : null;
};

/**
 * Top-k similar questions (same subtopic + language) by embedding cosine (spec §7.3, AI-plan S2
 * item 6). Only questions a viewer of this question may also see: the shared bank plus the
 * question's own tenant. [] when the question has no embedding yet.
 * Steps: load the question ([] if missing) → read its stored embedding → nearestSystem (exact
 * scan, itself excluded) → load those rows and summarize them, keeping the similarity order.
 * No similarity threshold here: it always returns the k closest, however far they are.
 */
export const findSimilar = async (questionId: string, k = 3): Promise<QuestionSummaryDto[]> => {
  const q = await repo.findById(questionId);
  if (!q) return [];
  const vector = await repo.embeddingOfSystem(questionId);
  if (!vector) return [];
  const near = await repo.nearestSystem(
    {
      subtopicId: q.subtopicId,
      language: q.language,
      excludeId: q.id,
      sharedOrTenant: q.ownerTenantId ?? null,
    },
    vector,
    k,
  );
  const byId = new Map((await repo.findByIds(near.map((n) => n.id))).map((x) => [x.id, x]));
  return summarize(near.map((n) => byId.get(n.id)).filter((x): x is Question => !!x));
};

// ---- AI pipeline helpers (written by the AI dev, reviewed by the BE dev; AI-plan §2) ----

/**
 * System-only: store a question's embedding (number[] of EMBEDDING_DIM).
 * The array is turned into pgvector's text form '[0.1,0.2,…]' for the raw SQL update.
 */
export const setEmbedding = async (questionId: string, vector: number[]) => {
  await repo.setEmbeddingSystem(questionId, `[${vector.join(',')}]`);
};

/**
 * System-only: live questions in this subtopic + language whose embedding has cosine similarity
 * ≥ threshold with `vector`, most similar first (all tenants, same scope as q_hash_live).
 * Fetches the `limit` nearest (default 1) and keeps those at or above `threshold`. With the
 * default 1, the result is [] or the single closest match: enough for a yes/no duplicate check.
 * Returns [{ id, similarity }] with similarity as a number.
 */
export const findNearDuplicates = async (
  bucket: Pick<BucketKey, 'subtopicId' | 'language'>,
  vector: number[],
  threshold: number,
  opts: { limit?: number; excludeId?: string } = {},
) => {
  const rows = await repo.nearestSystem(
    { subtopicId: bucket.subtopicId, language: bucket.language, excludeId: opts.excludeId },
    `[${vector.join(',')}]`,
    opts.limit ?? 1,
  );
  return rows
    .map((r) => ({ id: r.id, similarity: Number(r.similarity) }))
    .filter((r) => r.similarity >= threshold);
};

/**
 * System-only: questions needing a (re)verification: S1-stub results, or stuck in `generated`.
 * Returns ids (oldest first, at most `limit`); used by scripts/ai-eval/backfill-verification.ts.
 */
export const listUnverified = (stuckBefore: Date, limit = 500) => repo.unverifiedSystem(stuckBefore, limit);

/** System-only: ids of a generation job's questions in a status (resume after a crash). */
export const listByJob = (jobId: string, status: QuestionStatus) => repo.idsByJobSystem(jobId, status);

/**
 * System-only: `{ total, flagged, published }` = questions a generation job saved so far, how many
 * of them its verifier flagged, and how many were published as AI-verified (exact jobs). The generate worker uses it to rebuild the job's counters when a
 * run resumes after a crash (see processors/generate.ts, step 4).
 */
export const jobQuestionStats = (jobId: string) => repo.jobStatsSystem(jobId);

/**
 * System-only: what the verifier needs (key kept separate; it is never sent to the model).
 * Returns null if the question does not exist. `options` are the option texts in canonical position order;
 * keyIndex is the position of the correct one (-1 if none is marked correct).
 */
export const getForVerification = async (questionId: string) => {
  const q = await repo.findById(questionId);
  if (!q) return null;
  const options = (await repo.findOptions([q.id])).get(q.id) ?? [];
  return {
    id: q.id,
    ownerTenantId: q.ownerTenantId ?? null,
    createdBy: q.createdBy ?? null,
    subtopicId: q.subtopicId,
    language: q.language,
    difficulty: q.difficulty,
    status: q.status,
    stem: q.stem,
    options: options.map((o) => o.content),
    keyIndex: options.findIndex((o) => o.isCorrect),
  };
};
