// HTTP layer for /admin/audit-log: read req, call service, send envelope. No logic here.
import type { Request, Response } from 'express';
import { ctxFromReq } from '../../shared/ctx';
import { sendSuccess } from '../../shared/response';
import type { AuditLogQuery } from './schemas';
import * as service from './service';

export const listAuditLog = async (req: Request, res: Response) =>
  sendSuccess(
    res,
    200,
    'Audit log',
    await service.listAuditLog(ctxFromReq(req), req.query as unknown as AuditLogQuery),
  );
