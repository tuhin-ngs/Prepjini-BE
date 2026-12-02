import type { Ctx } from '../../shared/ctx';
import { forbidden } from '../../shared/errors';
import { decodeCursor, encodeCursor, type Page } from '../../shared/pagination';
import * as identity from '../identity/service';
import * as repo from './repo';
import type { AuditLogEntryDto, AuditLogQuery } from './schemas';

/**
 * Admin module service (BE-plan S2).
 * (Writing audit rows is a separate file, ./audit.service.ts, used by every module.)
 */

/**
 * GET /admin/audit-log (spec §15.2): who did what, when.
 * - Platform super admins see every tenant, including system rows (tenantId null), and may
 *   narrow to one tenant with ?tenantId=.
 * - Anyone else with admin.audit_log sees only their own tenant.
 */
export const listAuditLog = async (ctx: Ctx, query: AuditLogQuery): Promise<Page<AuditLogEntryDto>> => {
  const isPlatform = await identity.isPlatformTenant(ctx.tenantId);
  if (!isPlatform && query.tenantId && query.tenantId !== ctx.tenantId) {
    throw forbidden('You can only see your own organisation’s audit log');
  }
  const tenantId = isPlatform ? query.tenantId : ctx.tenantId;

  const cursor = decodeCursor<{ i: string }>(query.cursor);
  const rows = await repo.listAuditLog(
    {
      tenantId,
      actorId: query.actorId,
      action: query.action,
      entityType: query.entityType,
      entityId: query.entityId,
      from: query.from,
      to: query.to,
    },
    query.limit,
    cursor?.i ?? null,
  );

  const page = rows.slice(0, query.limit);
  const names = await identity.getUserNames(page.map((r) => r.actorId).filter((id): id is string => !!id));
  const last = page[page.length - 1];
  return {
    items: page.map((r) => ({
      id: String(r.id),
      tenantId: r.tenantId,
      actorId: r.actorId,
      actorName: r.actorId ? (names.get(r.actorId) ?? null) : null,
      action: r.action,
      entityType: r.entityType,
      entityId: r.entityId,
      before: r.before ?? null,
      after: r.after ?? null,
      ip: r.ip,
      createdAt: r.createdAt.toISOString(),
    })),
    nextCursor: rows.length > query.limit && last ? encodeCursor({ i: String(last.id) }) : null,
  };
};
