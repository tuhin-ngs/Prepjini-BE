import { Op, type WhereOptions } from 'sequelize';
import { env } from '../../config/env';
import { logger } from '../../config/logger';
import type { Ctx } from '../../shared/ctx';
import { enqueueEmail, type EmailJob } from '../../shared/email';
import { OPEN_REQUEST_STATUSES } from '../../shared/enums';
import { conflict, forbidden, notFound, validationFailed } from '../../shared/errors';
import { decodeCursor, toPage, type Page } from '../../shared/pagination';
import { can } from '../../shared/permissions';
import { audit } from '../admin/audit.service';
// generation/service imports this module too (a cycle). Safe: namespace import, used at runtime only.
import * as generation from '../generation/service';
import * as identity from '../identity/service';
import * as taxonomy from '../taxonomy/service';
import { QuestionRequest } from './models/questionRequest.model';
import type { CreateRequestBody, ListRequestsQuery, QuestionRequestDto, RejectRequestBody } from './schemas';

/**
 * Question requests: a teacher whose paper row is short asks an admin for more questions in that
 * bucket. Admins see a queue, start an exact generation job for it (generation/service.ts
 * planGeneration with requestId) or reject it. The teacher and admins get emails on each step.
 */

const LANGUAGE_NAMES: Record<string, string> = { en: 'English', hi: 'Hindi', sa: 'Sanskrit' };
const DIFFICULTY_NAMES: Record<number, string> = { 1: 'Easy', 2: 'Medium', 3: 'Hard' };

/** "Science › Light › Reflection › Mirrors", cached per call (many rows share a subtopic). */
const pathLabels = async (subtopicIds: string[]) => {
  const out = new Map<string, string>();
  for (const id of new Set(subtopicIds)) {
    try {
      out.set(id, (await taxonomy.getSubtopicContext(id)).pathLabel);
    } catch {
      out.set(id, '(removed subtopic)');
    }
  }
  return out;
};

const toDtos = async (rows: QuestionRequest[]): Promise<QuestionRequestDto[]> => {
  const userIds = rows.flatMap((r) => [r.requestedBy, r.handledBy]).filter((x): x is string => !!x);
  const [names, paths] = await Promise.all([
    userIds.length ? identity.getUserNames(userIds) : Promise.resolve(new Map<string, string>()),
    pathLabels(rows.map((r) => r.subtopicId)),
  ]);
  return rows.map((r) => ({
    id: r.id,
    requestedBy: r.requestedBy,
    requestedByName: names.get(r.requestedBy) ?? null,
    paperId: r.paperId ?? null,
    subtopicId: r.subtopicId,
    subtopicPath: paths.get(r.subtopicId) ?? '',
    language: r.language,
    difficulty: r.difficulty,
    count: r.requestedCount,
    note: r.note ?? null,
    status: r.status,
    generationJobId: r.generationJobId ?? null,
    handledBy: r.handledBy ?? null,
    handledByName: r.handledBy ? (names.get(r.handledBy) ?? null) : null,
    adminNote: r.adminNote ?? null,
    createdAt: r.createdAt.toISOString(),
    updatedAt: r.updatedAt.toISOString(),
  }));
};

const toDto = async (r: QuestionRequest) => (await toDtos([r]))[0]!;

/** Plain-text summary of a request for emails. */
const describe = (d: QuestionRequestDto) =>
  `${d.count} question(s) · ${d.subtopicPath} · ${LANGUAGE_NAMES[d.language] ?? d.language} · ${
    DIFFICULTY_NAMES[d.difficulty] ?? d.difficulty
  }`;

/** Queue emails; never throws (a mail problem must not fail the request). */
const sendEmails = async (jobs: EmailJob[]) => {
  for (const job of jobs) {
    try {
      await enqueueEmail(job);
    } catch (err) {
      logger.error('[requests] email enqueue failed', {
        template: job.template,
        error: (err as Error).message,
      });
    }
  }
};

/** Front-end origin, taken from the reset-password URL (the only FE URL in env). */
const link = (path: string) => `${new URL(env.FE_RESET_PASSWORD_URL).origin}${path}`;

// ---------------------------------------------------------------- teacher
/** POST /question-requests: ask the admins for more questions in one bucket. */
export const createRequest = async (ctx: Ctx, body: CreateRequestBody): Promise<QuestionRequestDto> => {
  const sub = await taxonomy.assertActiveSubtopic(body.subtopicId);
  if (!sub.languages.includes(body.language)) {
    throw validationFailed('This subtopic is not offered in that language', [
      { path: 'language', message: 'Not offered' },
    ]);
  }
  const open = await QuestionRequest.findOne({
    where: {
      requestedBy: ctx.userId,
      subtopicId: body.subtopicId,
      language: body.language,
      difficulty: body.difficulty,
      status: { [Op.in]: [...OPEN_REQUEST_STATUSES] },
    },
  });
  if (open) throw conflict('You already have an open request for these questions', { requestId: open.id });

  const row = await QuestionRequest.create({
    tenantId: ctx.tenantId,
    requestedBy: ctx.userId,
    paperId: body.paperId ?? null,
    subtopicId: body.subtopicId,
    language: body.language,
    difficulty: body.difficulty,
    requestedCount: body.count,
    note: body.note ?? null,
  });
  const dto = await toDto(row);
  await audit.record(ctx, 'question_request.create', 'question_request', row.id, null, dto);

  const admins = await identity.adminEmails();
  await sendEmails(
    admins.map((to) => ({
      template: 'question_request_new' as const,
      to,
      data: {
        teacher: dto.requestedByName ?? 'A teacher',
        summary: describe(dto),
        note: dto.note ?? '',
        link: link(`/admin/requests?id=${row.id}`),
      },
    })),
  );
  return dto;
};

// ---------------------------------------------------------------- list / read
/** GET /question-requests: admins see all (or `mine`), teachers only their own. Newest first. */
export const listRequests = async (ctx: Ctx, q: ListRequestsQuery): Promise<Page<QuestionRequestDto>> => {
  const admin = can(ctx.role, 'request.manage');
  const after = decodeCursor<{ c: string; i: string }>(q.cursor);
  const where: WhereOptions = {
    ...(admin && !q.mine ? {} : { requestedBy: ctx.userId }),
    ...(q.status ? { status: q.status } : {}),
    ...(after
      ? {
          [Op.or]: [
            { createdAt: { [Op.lt]: new Date(after.c) } },
            { createdAt: new Date(after.c), id: { [Op.lt]: after.i } },
          ],
        }
      : {}),
  };
  const rows = await QuestionRequest.findAll({
    where,
    order: [
      ['createdAt', 'DESC'],
      ['id', 'DESC'],
    ],
    limit: q.limit + 1,
  });
  const page = toPage(
    rows,
    q.limit,
    (r) => r,
    (r) => ({ c: r.createdAt.toISOString(), i: r.id }),
  );
  return { items: await toDtos(page.items), nextCursor: page.nextCursor };
};

/** GET /question-requests/:id: the owner or an admin. */
export const getRequest = async (ctx: Ctx, id: string): Promise<QuestionRequestDto> => {
  const r = await QuestionRequest.findByPk(id);
  if (!r || (!can(ctx.role, 'request.manage') && r.requestedBy !== ctx.userId)) {
    throw notFound('Request not found');
  }
  return toDto(r);
};

// ---------------------------------------------------------------- admin
/** POST /question-requests/:id/reject: admins, pending requests only. Emails the teacher. */
export const rejectRequest = async (ctx: Ctx, id: string, body: RejectRequestBody) => {
  const r = await QuestionRequest.findByPk(id);
  if (!r) throw notFound('Request not found');
  if (r.status !== 'pending') throw conflict(`This request is already ${r.status}`);
  const before = await toDto(r);
  await r.update({ status: 'rejected', handledBy: ctx.userId, adminNote: body.note });
  // update() leaves updatedAt as the column's now() literal, not a Date: re-read it
  await r.reload();
  const after = await toDto(r);
  await audit.record(ctx, 'question_request.reject', 'question_request', r.id, before, after);
  await notifyTeacher(after, 'question_request_rejected');
  return after;
};

/** Papers module: this user's open (pending / generating) requests for these subtopics. */
export const openRequestsFor = (userId: string, subtopicIds: string[]) =>
  subtopicIds.length
    ? QuestionRequest.findAll({
        where: {
          requestedBy: userId,
          status: { [Op.in]: [...OPEN_REQUEST_STATUSES] },
          subtopicId: subtopicIds,
        },
      })
    : Promise.resolve([]);

/** Called by generation planGeneration before it spends anything: the request must be pending. */
export const assertCanFulfil = async (id: string) => {
  const r = await QuestionRequest.findByPk(id);
  if (!r) throw notFound('Request not found');
  if (r.status !== 'pending') throw conflict(`This request is already ${r.status}`);
};

/** Called by planGeneration right after it created the exact job for this request. */
export const markGenerating = async (ctx: Ctx, id: string, jobId: string) => {
  if (!can(ctx.role, 'request.manage')) throw forbidden();
  const r = await QuestionRequest.findByPk(id);
  if (!r) return;
  await r.update({ status: 'generating', generationJobId: jobId, handledBy: ctx.userId });
  await audit.record(ctx, 'question_request.generating', 'question_request', id, null, { jobId });
};

/**
 * Called when a generation job ends (completed, partially_completed, failed, cancelled).
 * If it was fulfilling a request: completed → fulfilled, partially_completed → partially_fulfilled
 * (teacher emailed either way); failed / cancelled → back to pending so an admin can retry.
 * Never throws: the job is already finished and must not be failed by this.
 */
export const onJobFinished = async (jobId: string): Promise<void> => {
  try {
    const job = await generation.findJobRow(jobId);
    if (!job?.requestId) return;
    const r = await QuestionRequest.findByPk(job.requestId);
    if (!r || r.status !== 'generating' || r.generationJobId !== jobId) return;
    const status =
      job.status === 'completed'
        ? 'fulfilled'
        : job.status === 'partially_completed'
          ? 'partially_fulfilled'
          : 'pending';
    const made = job.untilVerified ? job.publishedCount : job.acceptedCount;
    await r.update({
      status,
      adminNote:
        status === 'pending'
          ? `Generation ${job.status}; the request is open again.`
          : `${job.publishedCount} question(s) published (AI-verified)` +
            (job.flaggedCount ? `, ${job.flaggedCount} sent to admin review` : '') +
            (status === 'partially_fulfilled' ? ` (${made} of ${job.targetCount} made)` : ''),
    });
    await r.reload(); // updatedAt is the now() literal after update(); toDto needs a Date
    await audit.record(null, `question_request.${status}`, 'question_request', r.id, null, { jobId });
    if (status !== 'pending') await notifyTeacher(await toDto(r), 'question_request_done');
  } catch (err) {
    logger.error('[requests] onJobFinished failed', { jobId, error: (err as Error).message });
  }
};

const notifyTeacher = async (
  d: QuestionRequestDto,
  template: 'question_request_done' | 'question_request_rejected',
) => {
  const to = await identity.getUserEmail(d.requestedBy);
  if (!to) return;
  await sendEmails([
    {
      template,
      to,
      data: {
        name: d.requestedByName ?? '',
        summary: describe(d),
        status: d.status,
        note: d.adminNote ?? '',
        link: link(`/teacher/requests?id=${d.id}`),
      },
    },
  ]);
};
