import type { NextFunction, Request, Response } from 'express';
import { can, type Capability } from '../shared/permissions';
import { forbidden, unauthenticated } from '../shared/errors';

/**
 * Route-level RBAC (spec §3.2). Use after `authenticate`:
 *   router.post('/nodes', authenticate, requirePermission('taxonomy.manage'), ...)
 * Ownership rules ("own drafts", "own classes") are checked in the service.
 */
export const requirePermission =
  (...capabilities: Capability[]) =>
  (req: Request, _res: Response, next: NextFunction): void => {
    if (!req.user) throw unauthenticated();
    const missing = capabilities.filter((c) => !can(req.user!.role, c));
    if (missing.length) throw forbidden();
    next();
  };
