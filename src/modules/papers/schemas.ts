import { DIFFICULTIES, GRADES, LANGUAGES, PAPER_STATUSES } from '../../shared/enums';
import { pageQuery } from '../../shared/pagination';
import { z } from '../../shared/zod';
import { QuestionSummaryDto } from '../questionbank/schemas';

/** Request / response shapes for /papers (question papers built from the published bank). */

const difficulty = z.union(
  DIFFICULTIES.map((d) => z.literal(d)) as [z.ZodLiteral<1>, z.ZodLiteral<2>, z.ZodLiteral<3>],
);

export const PaperRowInput = z
  .object({
    subtopicId: z.uuid(),
    language: z.enum(LANGUAGES),
    difficulty,
    count: z.number().int().min(1).max(200),
  })
  .openapi('PaperRowInput');

const paperFields = {
  title: z.string().trim().min(1).max(200),
  grade: z
    .number()
    .int()
    .refine((g) => (GRADES as readonly number[]).includes(g), 'Unknown grade')
    .nullable()
    .optional(),
  durationMin: z.number().int().min(1).max(600).nullable().optional(),
  marksCorrect: z.number().min(0).max(100).optional(),
  marksWrong: z.number().min(-100).max(0).optional().openapi({ description: 'Negative marking, e.g. -0.25' }),
};

export const CreatePaperBody = z
  .object({
    ...paperFields,
    rows: z.array(PaperRowInput).min(1).max(50),
  })
  .openapi('CreatePaperBody');
export type CreatePaperBody = z.infer<typeof CreatePaperBody>;

/** Any subset. `rows` replaces all rows; unchanged rows keep their questions. Back to draft. */
export const UpdatePaperBody = z
  .object({
    title: paperFields.title.optional(),
    grade: paperFields.grade,
    durationMin: paperFields.durationMin,
    marksCorrect: paperFields.marksCorrect,
    marksWrong: paperFields.marksWrong,
    rows: z.array(PaperRowInput).min(1).max(50).optional(),
  })
  .openapi('UpdatePaperBody');
export type UpdatePaperBody = z.infer<typeof UpdatePaperBody>;

export const ListPapersQuery = pageQuery
  .extend({
    status: z.enum(PAPER_STATUSES).optional(),
    /** Admins: 'true' = only my papers (default: everyone's). */
    mine: z
      .enum(['true', 'false'])
      .transform((v) => v === 'true')
      .optional(),
  })
  .openapi('ListPapersQuery');
export type ListPapersQuery = z.infer<typeof ListPapersQuery>;

export const PaperIdParams = z.object({ id: z.uuid() });
export const PaperItemParams = z.object({ id: z.uuid(), itemId: z.uuid() });

export const PaperRowDto = z
  .object({
    id: z.uuid(),
    subtopicId: z.uuid(),
    subtopicPath: z.string(),
    language: z.enum(LANGUAGES),
    difficulty: z.number().int(),
    count: z.number().int(),
    /** Questions the row has now. */
    have: z.number().int(),
    /** count − have (0 = complete). */
    shortBy: z.number().int(),
    /** The caller's open request for this bucket, if any (teachers). */
    openRequestId: z.uuid().nullable(),
    items: z.array(
      z.object({
        itemId: z.uuid(),
        position: z.number().int(),
        question: QuestionSummaryDto,
      }),
    ),
  })
  .openapi('PaperRow');

export const PaperSummaryDto = z
  .object({
    id: z.uuid(),
    title: z.string(),
    grade: z.number().int().nullable(),
    durationMin: z.number().int().nullable(),
    marksCorrect: z.number(),
    marksWrong: z.number(),
    status: z.enum(PAPER_STATUSES),
    createdBy: z.uuid(),
    createdByName: z.string().nullable(),
    /** Sum of row counts. */
    questionCount: z.number().int(),
    /** Sum of shortBy over the rows. */
    shortBy: z.number().int(),
    createdAt: z.string(),
    updatedAt: z.string(),
  })
  .openapi('PaperSummary');
export type PaperSummaryDto = z.infer<typeof PaperSummaryDto>;

export const PaperDto = PaperSummaryDto.extend({ rows: z.array(PaperRowDto) }).openapi('Paper');
export type PaperDto = z.infer<typeof PaperDto>;
