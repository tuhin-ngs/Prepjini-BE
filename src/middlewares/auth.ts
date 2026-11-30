import type { NextFunction, Request, Response } from 'express';
import { env } from '../config/env';
import { getRequestContext } from '../shared/context';
import { unauthenticated } from '../shared/errors';
import { resolveAuthUser } from '../modules/identity/service';

/**
 * Token sources, same order as LearnJini-BE auth.middleware.ts:
 *   1. HTTP-only cookie (browser)  2. `x-access-token` header  3. `Authorization: Bearer` (future apps)
 */
export const extractToken = (req: Request): string | undefined => {
  const cookie = req.cookies?.[env.AUTH_COOKIE_NAME];
  if (typeof cookie === 'string' && cookie) return cookie;
  const header = req.header('x-access-token');
  if (header) return header;
  const authz = req.header('authorization');
  if (authz?.startsWith('Bearer ')) return authz.slice(7).trim();
  return undefined;
};

const attach = async (req: Request, token: string) => {
  // The user is re-loaded from the DB on every request (as in LearnJini-BE), so role changes,
  // suspensions and password resets take effect immediately.
  const user = await resolveAuthUser(token);
  req.user = user;
  const ctx = getRequestContext();
  if (ctx) {
    ctx.userId = user.id;
    ctx.tenantId = user.tenantId;
  }
};

/** Requires a valid session. 401 UNAUTHENTICATED otherwise. */
export const authenticate = async (req: Request, _res: Response, next: NextFunction) => {
  const token = extractToken(req);
  if (!token) throw unauthenticated();
  await attach(req, token);
  next();
};

/** Attaches req.user when a valid token is present; anonymous requests pass through. */
export const optionalAuth = async (req: Request, _res: Response, next: NextFunction) => {
  const token = extractToken(req);
  if (token) {
    try {
      await attach(req, token);
    } catch {
      /* treat as anonymous */
    }
  }
  next();
};
