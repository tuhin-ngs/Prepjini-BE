import { Router } from 'express';
import { docRoute, pageOf } from '../../config/openapi';
import { authenticate } from '../../middlewares/auth';
import { requirePermission } from '../../middlewares/requirePermission';
import { validate } from '../../middlewares/validate';
import * as c from './controller';
import { AuditLogEntryDto, AuditLogQuery } from './schemas';

// =============================================================== /admin/audit-log
// Super admins only (capability admin.audit_log). Read-only: nobody can edit or delete entries.
export const adminAuditLogRouter = Router();
adminAuditLogRouter.use(authenticate, requirePermission('admin.audit_log'));

adminAuditLogRouter.get('/', validate({ query: AuditLogQuery }), c.listAuditLog);
docRoute({
  method: 'get',
  path: '/admin/audit-log',
  tag: 'Admin: audit log',
  errors: [403],
  summary: 'Who did what and when, newest first (filter by actor, action, entity, date)',
  description:
    'Platform super admins see all tenants (and system entries); others see only their own tenant. ' +
    'action accepts an exact name (question.approve) or a prefix ending in "." (question.).',
  query: AuditLogQuery,
  response: pageOf(AuditLogEntryDto),
});
