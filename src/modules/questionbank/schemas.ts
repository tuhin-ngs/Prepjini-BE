import { z } from '../../shared/zod';
import {
  BLOOM_LEVELS,
  DIFFICULTIES,
  EVENT_ACTOR_KINDS,
  LANGUAGES,
  QUESTION_EVENTS,
  QUESTION_SOURCES,
  QUESTION_STATUSES,
  REPORT_REASONS,
  REPORT_STATUSES,
  REVIEW_ACTIONS,
  VERIFIED_VIA,
} from '../../shared/enums';
import { pageQuery } from '../../shared/pagination';

// Server-side limits are a little looser than the static checks so that the static checks
// (not zod) produce the friendly per-field messages.
const text = (max: number) => z.string().max(max);
const difficulty = z.number().int().min(1).max(3);
const tags = z.array(z.string().trim().min(1).max(40)).max(20);
const queryBool = z
  .enum(['true', 'false'])
  .transform((v) => v === 'true')
  .optional();

const OptionInput = z.object({
  content: text(1000),
  isCorrect: z.boolean(),
  rationale: text(1500).nullable().optional(),
});

const options = z
  .array(OptionInput)
  .length(4, 'A question needs exactly 4 options')
  .refine((o) => o.filter((x) => x.isCorrect).length === 1, {
    message: 'Exactly one option must be correct',
  });

// ---------- DTOs ----------
export const OptionDto = z
  .object({
    id: z.uuid(),
    canonicalPos: z.number().int(),
    content: z.string(),
    isCorrect: z.boolean(),
    rationale: z.string().nullable(),
  })
  .openapi('QuestionOption');

const Range = z.object({ start: z.number().int(), end: z.number().int() });

export const QuestionSummaryDto = z
  .object({
    id: z.uuid(),
    ownerTenantId: z.uuid().nullable().openapi({ description: 'null = shared platform bank' }),
    subtopicId: z.uuid(),
    language: z.enum(LANGUAGES),
    difficulty: z.number().int(),
    bloomLevel: z.enum(BLOOM_LEVELS).nullable(),
    stem: z.string(),
    stemHighlights: z.array(Range).openapi({ description: 'Matches of q in the stem (UTF-16 offsets)' }),
    options: z.array(OptionDto),
    source: z.enum(QUESTION_SOURCES),
    status: z.enum(QUESTION_STATUSES),
    adminVerified: z.boolean(),
    verifiedVia: z.enum(VERIFIED_VIA).nullable().openapi({
      description:
        "'ai' = AI-verified (see verifiedModel); 'human' = approved by approvedBy; null = unpublished",
    }),
    verifiedModel: z.string().nullable().openapi({ description: 'Verifier model id when AI-verified' }),
    approvedBy: z.uuid().nullable(),
    approvedByName: z.string().nullable().openapi({ description: 'Name of the approver (human-verified)' }),
    version: z.number().int(),
    tags: z.array(z.string()),
    createdBy: z.uuid().nullable(),
    openReportCount: z.number().int(),
    usageCount: z.number().int().nullable().openapi({ description: 'Placeholder until analytics' }),
    pValue: z.number().nullable().openapi({ description: 'Placeholder until analytics' }),
    createdAt: z.string(),
  })
  .openapi('QuestionSummary');
export type QuestionSummaryDto = z.infer<typeof QuestionSummaryDto>;

export const QuestionDetailDto = QuestionSummaryDto.extend({
  explanation: z.string(),
  contentFormat: z.string(),
  rootQuestionId: z.uuid().nullable(),
  previousVersionId: z.uuid().nullable(),
  contentHash: z.string(),
  verification: z.record(z.string(), z.unknown()).nullable(),
  aiModel: z.string().nullable(),
  approvedAt: z.string().nullable(),
  retiredReason: z.string().nullable(),
  updatedAt: z.string(),
  versions: z.array(
    z.object({
      id: z.uuid(),
      version: z.number().int(),
      status: z.enum(QUESTION_STATUSES),
      retiredReason: z.string().nullable(),
      createdAt: z.string(),
    }),
  ),
  reviews: z.array(
    z.object({
      action: z.enum(REVIEW_ACTIONS),
      reviewerId: z.uuid(),
      comment: z.string().nullable(),
      createdAt: z.string(),
    }),
  ),
  stats: z.object({ usageCount: z.number().int().nullable(), pValue: z.number().nullable() }),
  similar: z.array(QuestionSummaryDto).openapi({
    description:
      'Up to 3 most similar questions (same subtopic + language, by embedding), for the review screen. ' +
      'Only questions the viewer may see; empty until this question has an embedding.',
  }),
}).openapi('QuestionDetail');
export type QuestionDetailDto = z.infer<typeof QuestionDetailDto>;

export const ReportDto = z
  .object({
    id: z.uuid(),
    questionId: z.uuid(),
    reportedBy: z.uuid(),
    reason: z.enum(REPORT_REASONS),
    details: z.string().nullable(),
    status: z.enum(REPORT_STATUSES),
    resolvedBy: z.uuid().nullable(),
    createdAt: z.string(),
  })
  .openapi('QuestionReport');
export type ReportDto = z.infer<typeof ReportDto>;

/** teacher_submitted = a teacher's question the AI verifier passed; it still needs an admin to publish. */
export const QUEUE_REASONS = ['needs_review', 'teacher_submitted', 'reported', 'auto_flagged'] as const;

/** One step in a question's lifecycle (question_events). */
export const QuestionEventDto = z
  .object({
    id: z.string(),
    questionId: z.uuid().openapi({ description: 'The version this happened on' }),
    version: z.number().int().nullable(),
    event: z.enum(QUESTION_EVENTS),
    actorId: z.uuid().nullable(),
    actorName: z.string().nullable(),
    actorKind: z.enum(EVENT_ACTOR_KINDS),
    fromStatus: z.enum(QUESTION_STATUSES).nullable(),
    toStatus: z.enum(QUESTION_STATUSES).nullable(),
    comment: z.string().nullable(),
    meta: z
      .record(z.string(), z.unknown())
      .nullable()
      .openapi({
        description:
          'Event details: edits {changes:[{field,before,after}]}, new_version {fromVersion,toVersion,changes}, ' +
          'reports {reportId,reason}, AI {model,match,confidence,issues}, generated {generationJobId,model}',
      }),
    createdAt: z.string(),
  })
  .openapi('QuestionEvent');
export type QuestionEventDto = z.infer<typeof QuestionEventDto>;

export const QuestionHistoryDto = z
  .object({ items: z.array(QuestionEventDto).openapi({ description: 'Oldest first, across all versions' }) })
  .openapi('QuestionHistory');
export type QuestionHistoryDto = z.infer<typeof QuestionHistoryDto>;

export const ReviewQueueItemDto = QuestionSummaryDto.extend({
  reasons: z.array(z.enum(QUEUE_REASONS)),
  enteredQueueAt: z.string().openapi({
    description: 'When it entered the queue: moved to its current status, or got its latest open report',
  }),
  lastEvent: z
    .object({
      event: z.enum(QUESTION_EVENTS),
      actorName: z.string().nullable(),
      actorKind: z.enum(EVENT_ACTOR_KINDS),
      createdAt: z.string(),
    })
    .nullable()
    .openapi({ description: 'The latest step in this question’s history' }),
}).openapi('ReviewQueueItem');

export const BucketHealthDto = z
  .object({
    subtopicId: z.uuid(),
    cells: z.array(
      z.object({
        language: z.enum(LANGUAGES),
        difficulty: z.number().int(),
        counts: z.record(z.enum(QUESTION_STATUSES), z.number().int()),
        published: z.number().int(),
        target: z
          .number()
          .int()
          .nullable()
          .openapi({ description: 'null until the AI SEED_TARGET setting exists' }),
      }),
    ),
  })
  .openapi('BucketHealth');

export const BulkReviewResultDto = z
  .object({
    approved: z.array(z.uuid()),
    skipped: z.array(z.object({ id: z.uuid(), reason: z.string() })),
  })
  .openapi('BulkReviewResult');

// ---------- requests ----------
export const CreateQuestionBody = z
  .object({
    subtopicId: z.uuid(),
    language: z.enum(LANGUAGES),
    difficulty,
    bloomLevel: z.enum(BLOOM_LEVELS).nullable().optional(),
    stem: text(2000),
    explanation: text(3000),
    options,
    tags: tags.optional(),
  })
  .openapi('CreateQuestionBody');
export type CreateQuestionBody = z.infer<typeof CreateQuestionBody>;

export const UpdateQuestionBody = z
  .object({
    subtopicId: z.uuid().optional(),
    language: z.enum(LANGUAGES).optional(),
    difficulty: difficulty.optional(),
    bloomLevel: z.enum(BLOOM_LEVELS).nullable().optional(),
    stem: text(2000).optional(),
    explanation: text(3000).optional(),
    options: options.optional().openapi({ description: 'All 4 options, in canonical order' }),
    tags: tags.optional(),
  })
  .refine((v) => Object.keys(v).length > 0, { message: 'Nothing to update' })
  .openapi('UpdateQuestionBody');
export type UpdateQuestionBody = z.infer<typeof UpdateQuestionBody>;

export const ListQuestionsQuery = pageQuery
  .extend({
    taxonomyNodeId: z.uuid().optional().openapi({ description: 'Any level: matches everything under it' }),
    language: z.enum(LANGUAGES).optional(),
    difficulty: z.coerce.number().int().min(1).max(3).optional(),
    status: z.enum(QUESTION_STATUSES).optional(),
    source: z.enum(QUESTION_SOURCES).optional(),
    adminVerified: queryBool,
    createdBy: z.union([z.literal('me'), z.uuid()]).optional(),
    createdFrom: z.iso.datetime({ offset: true }).optional(),
    createdTo: z.iso.datetime({ offset: true }).optional(),
    hasOpenReports: queryBool,
    q: z.string().trim().min(2).max(100).optional().openapi({ description: 'Search the stem' }),
  })
  .openapi('ListQuestionsQuery');
export type ListQuestionsQuery = z.infer<typeof ListQuestionsQuery>;

export const ReviewBody = z
  .object({
    action: z.enum(['approve', 'reject', 'admin_verify', 'retire', 'restore']),
    comment: z.string().trim().max(1000).optional(),
  })
  .refine((v) => !['reject', 'retire'].includes(v.action) || !!v.comment, {
    message: 'A reason is required to reject or retire',
    path: ['comment'],
  })
  .openapi('ReviewQuestionBody');
export type ReviewBody = z.infer<typeof ReviewBody>;

export const BulkReviewBody = z
  .object({
    ids: z.array(z.uuid()).min(1).max(100),
    comment: z.string().trim().max(1000).optional(),
  })
  .openapi('BulkReviewBody');
export type BulkReviewBody = z.infer<typeof BulkReviewBody>;

export const CreateReportBody = z
  .object({
    reason: z.enum(REPORT_REASONS),
    details: z.string().trim().max(500).optional(),
  })
  .openapi('CreateReportBody');
export type CreateReportBody = z.infer<typeof CreateReportBody>;

export const ResolveReportBody = z
  .object({
    status: z.enum(['resolved', 'dismissed']),
    comment: z.string().trim().max(1000).optional(),
  })
  .openapi('ResolveReportBody');
export type ResolveReportBody = z.infer<typeof ResolveReportBody>;

export const ReviewQueueQuery = pageQuery
  .extend({ reason: z.enum(QUEUE_REASONS).optional() })
  .openapi('ReviewQueueQuery');
export type ReviewQueueQuery = z.infer<typeof ReviewQueueQuery>;

export const IdParams = z.object({ id: z.uuid() });
export const SubtopicParams = z.object({ subtopicId: z.uuid() });

// difficulty list for bucket health
export const BUCKET_DIFFICULTIES = DIFFICULTIES;
