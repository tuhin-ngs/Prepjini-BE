import type { Transaction } from 'sequelize';
import type { Ctx } from '../../shared/ctx';
import { AuditLog } from './models/auditLog.model';

/**
 * audit.record(ctx, action, entityType, entityId, before, after)  (BE-plan §4 S0.9, spec §15.2)
 *
 * Call it for EVERY state change, inside the same transaction as the change when there is one,
 * so the audit row and the change commit or roll back together.
 * Action naming: '<entity>.<verb>', e.g. 'user.create', 'question.approve', 'taxonomy.move'.
 * Never pass secrets (password hashes, tokens): use the DTO, not the model.
 */
export const record = async (
  ctx: Pick<Ctx, 'tenantId' | 'userId' | 'ip'> | null,
  action: string,
  entityType: string,
  entityId: string | null,
  before: unknown,
  after: unknown,
  opts: { transaction?: Transaction } = {},
): Promise<void> => {
  await AuditLog.create(
    {
      tenantId: ctx?.tenantId ?? null,
      actorId: ctx?.userId ?? null,
      action,
      entityType,
      entityId,
      before: before ?? null,
      after: after ?? null,
      ip: ctx?.ip ?? null,
    },
    { transaction: opts.transaction },
  );
};

/** Import as `audit` and call `audit.record(...)`. */
export const audit = { record };
