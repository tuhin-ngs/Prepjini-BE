import { z } from '../../shared/zod';
import { pageQuery } from '../../shared/pagination';

// ---------- DTOs ----------
export const AuditLogEntryDto = z
  .object({
    id: z.string().openapi({ description: 'Increasing number (as a string)' }),
    tenantId: z.uuid().nullable().openapi({ description: 'null = system action (seed, AI verification)' }),
    actorId: z.uuid().nullable(),
    actorName: z.string().nullable(),
    action: z.string().openapi({ example: 'question.approve' }),
    entityType: z.string().openapi({ example: 'question' }),
    entityId: z.uuid().nullable(),
    before: z.unknown().nullable(),
    after: z.unknown().nullable(),
    ip: z.string().nullable(),
    createdAt: z.string(),
  })
  .openapi('AuditLogEntry');
export type AuditLogEntryDto = z.infer<typeof AuditLogEntryDto>;

// ---------- requests ----------
export const AuditLogQuery = pageQuery
  .extend({
    actorId: z.uuid().optional().openapi({ description: 'Who did it' }),
    action: z
      .string()
      .trim()
      .min(1)
      .max(80)
      .optional()
      .openapi({ description: 'Exact action (question.approve), or a prefix ending in "." (question.)' }),
    entityType: z.string().trim().min(1).max(40).optional().openapi({ example: 'question' }),
    entityId: z.uuid().optional(),
    from: z.iso.datetime({ offset: true }).optional(),
    to: z.iso.datetime({ offset: true }).optional(),
    tenantId: z.uuid().optional().openapi({ description: 'Platform admins only: one tenant' }),
  })
  .openapi('AuditLogQuery');
export type AuditLogQuery = z.infer<typeof AuditLogQuery>;
