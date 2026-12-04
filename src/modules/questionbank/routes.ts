import { Router } from 'express';
import { docRoute, pageOf } from '../../config/openapi';
import { authenticate } from '../../middlewares/auth';
import { requirePermission } from '../../middlewares/requirePermission';
import { validate } from '../../middlewares/validate';
import * as c from './controller';
import {
  BucketHealthDto,
  BulkReviewBody,
  BulkReviewResultDto,
  CreateQuestionBody,
  CreateReportBody,
  IdParams,
  ListQuestionsQuery,
  QuestionDetailDto,
  QuestionHistoryDto,
  QuestionSummaryDto,
  ReportDto,
  ResolveReportBody,
  ReviewBody,
  ReviewQueueItemDto,
  ReviewQueueQuery,
  SubtopicParams,
  UpdateQuestionBody,
} from './schemas';

const TAG = 'Question bank';

// =============================================================== /questions
export const questionsRouter = Router();
questionsRouter.use(authenticate);

// static paths first, so they are not captured by /:id
questionsRouter.post(
  '/review/bulk',
  requirePermission('question.approve'),
  validate({ body: BulkReviewBody }),
  c.bulkReview,
);
docRoute({
  method: 'post',
  path: '/questions/review/bulk',
  tag: TAG,
  errors: [403],
  summary: 'Approve many auto_verified questions (others are skipped with a reason)',
  body: BulkReviewBody,
  response: BulkReviewResultDto,
});

questionsRouter.patch(
  '/reports/:id',
  requirePermission('question.review_queue'),
  validate({ params: IdParams, body: ResolveReportBody }),
  c.resolveReport,
);
docRoute({
  method: 'patch',
  path: '/questions/reports/:id',
  tag: TAG,
  errors: [403, 404, 409],
  summary: 'Resolve or dismiss a report (content admins)',
  params: IdParams,
  body: ResolveReportBody,
  response: ReportDto,
});

questionsRouter.get(
  '/',
  requirePermission('question.view_bank'),
  validate({ query: ListQuestionsQuery }),
  c.list,
);
docRoute({
  method: 'get',
  path: '/questions',
  tag: TAG,
  errors: [403],
  summary: 'Search and filter the bank (teachers: published + own; admins: all in scope)',
  query: ListQuestionsQuery,
  response: pageOf(QuestionSummaryDto),
});

questionsRouter.post(
  '/',
  requirePermission('question.author'),
  validate({ body: CreateQuestionBody }),
  c.create,
);
docRoute({
  method: 'post',
  path: '/questions',
  tag: TAG,
  successStatus: 201,
  errors: [403, 404, 409],
  summary: 'Author a question (static checks + dedupe, then verification)',
  description: 'Content check failures return 400 with details [{rule, field, message}].',
  body: CreateQuestionBody,
  response: QuestionDetailDto,
});

questionsRouter.get('/:id', requirePermission('question.view_bank'), validate({ params: IdParams }), c.get);
docRoute({
  method: 'get',
  path: '/questions/:id',
  tag: TAG,
  errors: [403, 404],
  summary: 'Full question incl. answer key, verification, versions and reviews',
  params: IdParams,
  response: QuestionDetailDto,
});

questionsRouter.get(
  '/:id/history',
  requirePermission('question.view_bank'),
  validate({ params: IdParams }),
  c.history,
);
docRoute({
  method: 'get',
  path: '/questions/:id/history',
  tag: TAG,
  errors: [403, 404],
  summary:
    'Lifecycle of a question across all its versions: who created, edited (with diff), approved, reported… and when',
  params: IdParams,
  response: QuestionHistoryDto,
});

questionsRouter.patch(
  '/:id',
  requirePermission('question.author'),
  validate({ params: IdParams, body: UpdateQuestionBody }),
  c.update,
);
docRoute({
  method: 'patch',
  path: '/questions/:id',
  tag: TAG,
  errors: [403, 404, 409],
  summary: 'Edit (unpublished: in place; published: creates a new version)',
  params: IdParams,
  body: UpdateQuestionBody,
  response: QuestionDetailDto,
});

questionsRouter.post('/:id/review', validate({ params: IdParams, body: ReviewBody }), c.review);
docRoute({
  method: 'post',
  path: '/questions/:id/review',
  tag: TAG,
  errors: [403, 404, 409],
  summary: 'approve | reject | admin_verify | retire | restore (spec §6.7)',
  params: IdParams,
  body: ReviewBody,
  response: QuestionDetailDto,
});

questionsRouter.post(
  '/:id/reports',
  requirePermission('question.report'),
  validate({ params: IdParams, body: CreateReportBody }),
  c.report,
);
docRoute({
  method: 'post',
  path: '/questions/:id/reports',
  tag: TAG,
  successStatus: 201,
  errors: [403, 404, 409],
  summary: 'Report a problem with a question (students and teachers)',
  params: IdParams,
  body: CreateReportBody,
  response: ReportDto,
});

// =============================================================== /review-queue
export const reviewQueueRouter = Router();
reviewQueueRouter.use(authenticate, requirePermission('question.review_queue'));

reviewQueueRouter.get('/', validate({ query: ReviewQueueQuery }), c.reviewQueue);
docRoute({
  method: 'get',
  path: '/review-queue',
  tag: TAG,
  errors: [403],
  summary: 'needs_review, reported (≥ 3 open, or a staff wrong_answer report) and auto-flagged questions',
  query: ReviewQueueQuery,
  response: pageOf(ReviewQueueItemDto),
});

// =============================================================== /buckets
export const bucketsRouter = Router();
bucketsRouter.use(authenticate, requirePermission('question.view_bank'));

bucketsRouter.get('/:subtopicId/health', validate({ params: SubtopicParams }), c.bucketHealth);
docRoute({
  method: 'get',
  path: '/buckets/:subtopicId/health',
  tag: TAG,
  errors: [403, 404],
  summary: 'Counts per language × difficulty × status for a subtopic',
  params: SubtopicParams,
  response: BucketHealthDto,
});
