// HTTP layer for /auth and /admin/users: read req, call service, send envelope. No logic here.
import type { CookieOptions, Request, Response } from 'express';
import { env, isProd } from '../../config/env';
import { ctxFromReq } from '../../shared/ctx';
import { unauthenticated } from '../../shared/errors';
import { sendSuccess } from '../../shared/response';
import * as service from './service';

// Same cookie as LearnJini-BE login (httpOnly, sameSite strict, secure in production).
const cookieOptions = (): CookieOptions => ({
  httpOnly: true,
  secure: isProd || env.AUTH_COOKIE_SECURE,
  sameSite: 'strict',
  maxAge: env.AUTH_COOKIE_MAX_AGE_MS,
  path: '/',
});

// ---------- auth ----------
export const signup = async (req: Request, res: Response) => {
  const { user, token } = await service.signup(req.body, req.ip);
  res.cookie(env.AUTH_COOKIE_NAME, token, cookieOptions());
  return sendSuccess(res, 201, 'Account created', { user });
};

export const login = async (req: Request, res: Response) => {
  const { user, token } = await service.login(req.body);
  res.cookie(env.AUTH_COOKIE_NAME, token, cookieOptions());
  return sendSuccess(res, 200, 'Logged in', { user });
};

export const logout = async (_req: Request, res: Response) => {
  const { maxAge: _maxAge, ...opts } = cookieOptions();
  res.clearCookie(env.AUTH_COOKIE_NAME, opts);
  return sendSuccess(res, 200, 'Logged out', null);
};

export const me = async (req: Request, res: Response) => {
  if (!req.user) throw unauthenticated();
  return sendSuccess(res, 200, 'Current user', await service.me(req.user));
};

export const forgotPassword = async (req: Request, res: Response) => {
  await service.forgotPassword(req.body.email);
  return sendSuccess(res, 200, 'If an account exists for this email, a reset link has been sent', null);
};

export const resetPassword = async (req: Request, res: Response) => {
  await service.resetPassword(req.body.token, req.body.password, req.ip);
  return sendSuccess(res, 200, 'Password updated. Please log in again.', null);
};

// ---------- admin users ----------
export const listUsers = async (req: Request, res: Response) =>
  sendSuccess(res, 200, 'Users', await service.adminListUsers(ctxFromReq(req), req.query as never));

export const getUser = async (req: Request, res: Response) =>
  sendSuccess(res, 200, 'User', await service.adminGetUser(ctxFromReq(req), String(req.params.id)));

export const createUser = async (req: Request, res: Response) =>
  sendSuccess(res, 201, 'User created', await service.adminCreateUser(ctxFromReq(req), req.body));

export const updateUser = async (req: Request, res: Response) =>
  sendSuccess(
    res,
    200,
    'User updated',
    await service.adminUpdateUser(ctxFromReq(req), String(req.params.id), req.body),
  );
