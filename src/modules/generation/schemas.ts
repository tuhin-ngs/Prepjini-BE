import { DIFFICULTIES, GENERATION_JOB_KINDS, GENERATION_JOB_STATUSES, LANGUAGES } from '../../shared/enums';
import { z } from '../../shared/zod';

// ---------- requests ----------
export const PlanBody = z
  .object({
    subtopicId: z.uuid(),
    language: z.enum(LANGUAGES),
    difficulty: z.union(
      DIFFICULTIES.map((d) => z.literal(d)) as [z.ZodLiteral<1>, z.ZodLiteral<2>, z.ZodLiteral<3>],
    ),
    count: z
      .number()
      .int()
      .min(1)
      .max(200)
      .openapi({ description: 'Questions wanted (seed: target bucket size)' }),
    mode: z
      .enum(['random_per_student', 'fixed'])
      .default('fixed')
      .openapi({ description: 'random_per_student needs count × POOL_MULTIPLIER in the bank (spec §6.4)' }),
    kind: z.enum(GENERATION_JOB_KINDS).default('on_demand').openapi({ description: 'seed needs ai.seed' }),
  })
  .openapi('GenerationPlanBody');
export type PlanBody = z.infer<typeof PlanBody>;

export const JobIdParams = z.object({ id: z.uuid() });

export const AiUsageQuery = z
  .object({
    from: z.iso.datetime({ offset: true }).optional().openapi({ description: 'Default: 30 days ago' }),
    to: z.iso.datetime({ offset: true }).optional().openapi({ description: 'Default: now' }),
    userId: z.uuid().optional().openapi({ description: 'admin.ai_usage_all only: one user' }),
  })
  .openapi('AiUsageQuery');
export type AiUsageQuery = z.infer<typeof AiUsageQuery>;

// ---------- DTOs ----------
export const GenerationJobDto = z
  .object({
    id: z.uuid(),
    subtopicId: z.uuid(),
    language: z.enum(LANGUAGES),
    difficulty: z.number().int(),
    kind: z.enum(GENERATION_JOB_KINDS),
    status: z.enum(GENERATION_JOB_STATUSES),
    requestedBy: z.uuid(),
    requestedCount: z.number().int(),
    availableCount: z.number().int(),
    targetCount: z.number().int(),
    producedCount: z.number().int().openapi({ description: 'Items the model returned' }),
    acceptedCount: z.number().int().openapi({ description: 'Saved to the bank (passed checks + dedupe)' }),
    flaggedCount: z
      .number()
      .int()
      .openapi({ description: 'Saved but needs_review (verifier disagreed/unsure)' }),
    rejectionCounts: z.record(z.string(), z.number()).openapi({ description: 'Dropped items by reason' }),
    costUsd: z.number(),
    error: z.string().nullable(),
    resumeAt: z
      .string()
      .nullable()
      .openapi({ description: 'Paused jobs: when they resume (next IST midnight)' }),
    createdAt: z.string(),
    startedAt: z.string().nullable(),
    finishedAt: z.string().nullable(),
  })
  .openapi('GenerationJob');
export type GenerationJobDto = z.infer<typeof GenerationJobDto>;

export const PlanResultDto = z
  .object({
    action: z.enum(['use_bank', 'attach', 'generating']).openapi({
      description:
        'use_bank = enough questions, no AI call; attach = a job for this bucket is already running',
    }),
    available: z.number().int(),
    needed: z.number().int(),
    target: z.number().int().optional().openapi({ description: 'Questions the job will try to add' }),
    jobId: z.uuid().optional(),
    job: GenerationJobDto.optional(),
    dryRun: z.boolean(),
  })
  .openapi('GenerationPlanResult');
export type PlanResultDto = z.infer<typeof PlanResultDto>;

const UsageRow = z.object({
  key: z.string().nullable(),
  costUsd: z.number(),
  calls: z.number(),
  failed: z.number(),
});

export const AiUsageReportDto = z
  .object({
    from: z.string(),
    to: z.string(),
    scope: z.enum(['all', 'own']),
    totalCostUsd: z.number(),
    totalCalls: z.number(),
    byDay: z.array(UsageRow),
    byModel: z.array(UsageRow),
    byPurpose: z.array(UsageRow),
    byUser: z.array(UsageRow.extend({ name: z.string().nullable() })),
    jobs: z.number(),
    produced: z.number(),
    accepted: z.number(),
    flagged: z.number(),
    acceptanceRate: z.number().nullable().openapi({ description: 'accepted / produced' }),
    verificationMismatchRate: z.number().nullable().openapi({ description: 'flagged / accepted' }),
    todaySpendUsd: z.number(),
    dailyBudgetUsd: z.number(),
  })
  .openapi('AiUsageReport');
export type AiUsageReportDto = z.infer<typeof AiUsageReportDto>;
