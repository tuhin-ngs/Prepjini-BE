import type { Request } from 'express';
import type { Role } from './enums';
import { unauthenticated } from './errors';

/**
 * Every repository function takes a Ctx and scopes its queries by tenantId (spec §4.5).
 * Never build a Ctx from request input; it always comes from the authenticated user.
 */
export interface Ctx {
  tenantId: string;
  userId: string;
  role: Role;
  ip?: string;
}

/** Build the Ctx from the logged-in user (controllers call this and pass it to services). */
export const ctxFromReq = (req: Request): Ctx => {
  if (!req.user) throw unauthenticated();
  return { tenantId: req.user.tenantId, userId: req.user.id, role: req.user.role, ip: req.ip };
};

/** For seeders, workers and system jobs. */
export const systemCtx = (tenantId: string, userId: string): Ctx => ({
  tenantId,
  userId,
  role: 'super_admin',
});
