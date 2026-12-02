import { Op, type WhereOptions } from 'sequelize';
import { AuditLog } from './models/auditLog.model';

/** Filters for the audit log list (all optional, combined with AND). */
export interface AuditLogFilters {
  /** undefined = every tenant incl. system rows (platform admins); a uuid = only that tenant. */
  tenantId?: string;
  actorId?: string;
  action?: string;
  entityType?: string;
  entityId?: string;
  from?: string;
  to?: string;
}

/**
 * Audit log, newest first. Keyset on the increasing `id`; fetches limit + 1 rows.
 * Tenant scoping is decided by the service (platform admins may see all tenants).
 */
export const listAuditLog = (f: AuditLogFilters, limit: number, beforeId: string | null) => {
  const and: WhereOptions[] = [];
  if (f.tenantId) and.push({ tenantId: f.tenantId });
  if (f.actorId) and.push({ actorId: f.actorId });
  if (f.action) {
    // "question." = every question.* action; otherwise an exact match
    and.push(f.action.endsWith('.') ? { action: { [Op.startsWith]: f.action } } : { action: f.action });
  }
  if (f.entityType) and.push({ entityType: f.entityType });
  if (f.entityId) and.push({ entityId: f.entityId });
  if (f.from) and.push({ createdAt: { [Op.gte]: f.from } });
  if (f.to) and.push({ createdAt: { [Op.lte]: f.to } });
  if (beforeId) and.push({ id: { [Op.lt]: beforeId } });
  return AuditLog.findAll({ where: { [Op.and]: and }, order: [['id', 'DESC']], limit: limit + 1 });
};
