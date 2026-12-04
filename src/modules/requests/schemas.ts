import { DIFFICULTIES, LANGUAGES, QUESTION_REQUEST_STATUSES } from '../../shared/enums';
import { pageQuery } from '../../shared/pagination';
import { z } from '../../shared/zod';

/** Request / response shapes for /question-requests (teacher asks an admin for more questions). */

export const CreateRequestBody = z
  .object({
    subtopicId: z.uuid(),
    language: z.enum(LANGUAGES),
    difficulty: z.union(
      DIFFICULTIES.map((d) => z.literal(d)) as [z.ZodLiteral<1>, z.ZodLiteral<2>, z.ZodLiteral<3>],
    ),
    count: z.number().int().min(1).max(200).openapi({ description: 'How many more questions are needed' }),
    note: z.string().trim().max(1000).optional(),
    /** The paper whose row is short, if any. */
    paperId: z.uuid().optional(),
  })
  .openapi('CreateQuestionRequestBody');
export type CreateRequestBody = z.infer<typeof CreateRequestBody>;

export const RejectRequestBody = z
  .object({ note: z.string().trim().min(1).max(1000) })
  .openapi('RejectQuestionRequestBody');
export type RejectRequestBody = z.infer<typeof RejectRequestBody>;

export const ListRequestsQuery = pageQuery
  .extend({
    status: z.enum(QUESTION_REQUEST_STATUSES).optional(),
    /** 'true' = only my own requests (admins see everyone's by default). */
    mine: z
      .enum(['true', 'false'])
      .transform((v) => v === 'true')
      .optional(),
  })
  .openapi('ListQuestionRequestsQuery');
export type ListRequestsQuery = z.infer<typeof ListRequestsQuery>;

export const RequestIdParams = z.object({ id: z.uuid() });

export const QuestionRequestDto = z
  .object({
    id: z.uuid(),
    requestedBy: z.uuid(),
    requestedByName: z.string().nullable(),
    paperId: z.uuid().nullable(),
    subtopicId: z.uuid(),
    /** "Science › Light › Reflection › Mirrors" */
    subtopicPath: z.string(),
    language: z.enum(LANGUAGES),
    difficulty: z.number().int(),
    count: z.number().int(),
    note: z.string().nullable(),
    status: z.enum(QUESTION_REQUEST_STATUSES),
    generationJobId: z.uuid().nullable(),
    handledBy: z.uuid().nullable(),
    handledByName: z.string().nullable(),
    adminNote: z.string().nullable(),
    createdAt: z.string(),
    updatedAt: z.string(),
  })
  .openapi('QuestionRequest');
export type QuestionRequestDto = z.infer<typeof QuestionRequestDto>;
