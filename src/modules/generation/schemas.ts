import { DIFFICULTIES, GENERATION_JOB_KINDS, GENERATION_JOB_STATUSES, LANGUAGES } from '../../shared/enums';
import { z } from '../../shared/zod';

/**
 * Request and response shapes (zod) for the generation API: POST /generation/plan,
 * POST /generation/jobs, GET /generation/jobs/:id (+ SSE events), POST /generation/jobs/:id/cancel
 * and GET /admin/ai-usage. routes.ts uses them for validation and the OpenAPI docs; service.ts
 * builds the DTOs. Spec §6.4, §13.3, US-2.6.
 */

// ---------- requests ----------
/** Body of POST /generation/plan (dry run) and POST /generation/jobs (real run). */
export const PlanBody = z
  .object({
    /** The subtopic (taxonomy node) to get questions for. */
    subtopicId: z.uuid(),
    /** Question language: 'en' | 'hi' | 'sa'. */
    language: z.enum(LANGUAGES),
    /** Difficulty level: 1, 2 or 3. Together with subtopic + language this is the "bucket". */
    difficulty: z.union(
      DIFFICULTIES.map((d) => z.literal(d)) as [z.ZodLiteral<1>, z.ZodLiteral<2>, z.ZodLiteral<3>],
    ),
    /** Questions wanted, 1–200. */
    count: z
      .number()
      .int()
      .min(1)
      .max(200)
      .openapi({ description: 'Questions wanted (seed: target bucket size)' }),
    /** 'fixed' (default) or 'random_per_student' (needs a bigger pool, see planner.ts). */
    mode: z
      .enum(['random_per_student', 'fixed'])
      .default('fixed')
      .openapi({ description: 'random_per_student needs count × POOL_MULTIPLIER in the bank (spec §6.4)' }),
    /** 'on_demand' (default), 'seed' or 'exact'. Seed and exact jobs need the `ai.seed` permission. */
    kind: z
      .enum(GENERATION_JOB_KINDS)
      .default('on_demand')
      .openapi({ description: 'seed / exact need ai.seed. exact = generate exactly `count` new questions' }),
    /** exact jobs: false = stop at `count` saved; true = keep going until `count` are AI-verified. */
    untilVerified: z
      .boolean()
      .default(false)
      .openapi({ description: 'exact only: keep generating until `count` questions are AI-verified' }),
    /** The question request this job fulfils (optional, exact jobs). */
    requestId: z.uuid().optional(),
  })
  .openapi('GenerationPlanBody');
export type PlanBody = z.infer<typeof PlanBody>;

/** Path params of /generation/jobs/:id routes. */
export const JobIdParams = z.object({ id: z.uuid() });

/** Query string of GET /admin/ai-usage. Dates are ISO 8601 with a time-zone offset. */
export const AiUsageQuery = z
  .object({
    /** Window start (inclusive). */
    from: z.iso.datetime({ offset: true }).optional().openapi({ description: 'Default: 30 days ago' }),
    /** Window end (exclusive). */
    to: z.iso.datetime({ offset: true }).optional().openapi({ description: 'Default: now' }),
    /** Only one user's usage; honoured only for callers with admin.ai_usage_all. */
    userId: z.uuid().optional().openapi({ description: 'admin.ai_usage_all only: one user' }),
  })
  .openapi('AiUsageQuery');
export type AiUsageQuery = z.infer<typeof AiUsageQuery>;

// ---------- DTOs ----------
/**
 * One generation job as sent to clients (GET /jobs/:id, SSE progress events, plan result).
 * Mirrors the generation_jobs row (models/generationJob.model.ts); dates are ISO strings and cost
 * is converted from micro-USD to USD.
 */
export const GenerationJobDto = z
  .object({
    id: z.uuid(),
    /** Bucket: subtopic + language + difficulty. */
    subtopicId: z.uuid(),
    language: z.enum(LANGUAGES),
    difficulty: z.number().int(),
    /** 'on_demand' | 'seed' | 'exact'. */
    kind: z.enum(GENERATION_JOB_KINDS),
    /** exact jobs: keep generating until targetCount are AI-verified. */
    untilVerified: z.boolean(),
    /** The question request this job fulfils, else null. */
    requestId: z.uuid().nullable(),
    /** queued | running | paused | completed | partially_completed | failed | cancelled. */
    status: z.enum(GENERATION_JOB_STATUSES),
    /** User who started the job. */
    requestedBy: z.uuid(),
    /** `count` from the request. */
    requestedCount: z.number().int(),
    /** Questions in the bank when the job was planned. */
    availableCount: z.number().int(),
    /** Questions the job tries to add (see planner.ts computeGap). */
    targetCount: z.number().int(),
    producedCount: z.number().int().openapi({ description: 'Items the model returned' }),
    acceptedCount: z.number().int().openapi({ description: 'Saved to the bank (passed checks + dedupe)' }),
    flaggedCount: z
      .number()
      .int()
      .openapi({ description: 'Saved but needs_review (verifier disagreed/unsure)' }),
    publishedCount: z
      .number()
      .int()
      .openapi({ description: 'exact jobs: AI-verified and published straight away' }),
    /** e.g. { near_dup: 3, banned_phrase: 1 }. */
    rejectionCounts: z.record(z.string(), z.number()).openapi({ description: 'Dropped items by reason' }),
    /** AI cost of this job so far, in USD. */
    costUsd: z.number(),
    /** Error message when the job failed, else null. */
    error: z.string().nullable(),
    resumeAt: z
      .string()
      .nullable()
      .openapi({ description: 'Paused jobs: when they resume (next IST midnight)' }),
    createdAt: z.string(),
    /** When the worker started running it (null until then). */
    startedAt: z.string().nullable(),
    /** When it reached a final status (null until then). */
    finishedAt: z.string().nullable(),
  })
  .openapi('GenerationJob');
export type GenerationJobDto = z.infer<typeof GenerationJobDto>;

/** Response of POST /generation/plan and POST /generation/jobs (spec §13.3). */
export const PlanResultDto = z
  .object({
    /** generating = a new job was (or, on a dry run, would be) started. */
    action: z.enum(['use_bank', 'attach', 'generating']).openapi({
      description:
        'use_bank = enough questions, no AI call; attach = a job for this bucket is already running',
    }),
    /** Questions already in the bank. */
    available: z.number().int(),
    /** Questions the bank must hold for this request (see planner.ts). */
    needed: z.number().int(),
    target: z.number().int().optional().openapi({ description: 'Questions the job will try to add' }),
    /** The new or existing job to follow (absent for use_bank and when no job exists yet). */
    jobId: z.uuid().optional(),
    job: GenerationJobDto.optional(),
    /** true for POST /generation/plan (nothing was created). */
    dryRun: z.boolean(),
  })
  .openapi('GenerationPlanResult');
export type PlanResultDto = z.infer<typeof PlanResultDto>;

/** One group in the usage report (a day, model, purpose or user). */
const UsageRow = z.object({
  /** The group value, e.g. "2026-12-02" (IST day), a model id, a purpose or a user id. */
  key: z.string().nullable(),
  /** Spend in USD. */
  costUsd: z.number(),
  /** AI call attempts. */
  calls: z.number(),
  /** Attempts that failed. */
  failed: z.number(),
});

/** Response of GET /admin/ai-usage (US-2.6). */
export const AiUsageReportDto = z
  .object({
    /** Window actually used, ISO strings. */
    from: z.string(),
    to: z.string(),
    /** 'all' = whole platform (admins); 'own' = only the caller's usage. */
    scope: z.enum(['all', 'own']),
    /** Spend in the window, USD. */
    totalCostUsd: z.number(),
    totalCalls: z.number(),
    byDay: z.array(UsageRow),
    byModel: z.array(UsageRow),
    byPurpose: z.array(UsageRow),
    /** Per user, with the user's name (empty for scope 'own'). */
    byUser: z.array(UsageRow.extend({ name: z.string().nullable() })),
    /** Job totals for jobs created in the window. */
    jobs: z.number(),
    produced: z.number(),
    accepted: z.number(),
    flagged: z.number(),
    acceptanceRate: z.number().nullable().openapi({ description: 'accepted / produced' }),
    verificationMismatchRate: z.number().nullable().openapi({ description: 'flagged / accepted' }),
    /** Platform spend since 00:00 IST today, USD. */
    todaySpendUsd: z.number(),
    /** Current platform daily cap, USD. */
    dailyBudgetUsd: z.number(),
  })
  .openapi('AiUsageReport');
export type AiUsageReportDto = z.infer<typeof AiUsageReportDto>;
