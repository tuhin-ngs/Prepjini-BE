import { Router } from 'express';
import { z } from '../../shared/zod';
import { docRoute, pageOf } from '../../config/openapi';
import { authenticate } from '../../middlewares/auth';
import { rateLimit } from '../../middlewares/rateLimit';
import { requirePermission } from '../../middlewares/requirePermission';
import { validate } from '../../middlewares/validate';
import * as c from './controller';
import {
  AdminCreateUserBody,
  AdminUpdateUserBody,
  ForgotPasswordBody,
  IdParams,
  ListUsersQuery,
  LoginBody,
  MeDto,
  ResetPasswordBody,
  SignupBody,
  UserDto,
} from './schemas';

// =============================================================== /auth
export const authRouter = Router();
const UserPayload = z.object({ user: UserDto });

authRouter.post(
  '/signup',
  rateLimit({ name: 'auth.signup', windowSec: 60, max: 5 }),
  validate({ body: SignupBody }),
  c.signup,
);
docRoute({
  method: 'post',
  path: '/auth/signup',
  tag: 'Auth',
  auth: false,
  successStatus: 201,
  summary: 'Student self-signup (sets the jwt cookie)',
  body: SignupBody,
  response: UserPayload,
  errors: [409, 429],
});

authRouter.post(
  '/login',
  // Per IP: generous, so a whole school behind one IP can log in together. Password guessing is
  // stopped per email in service.login (5 failed attempts → locked for 15 minutes).
  rateLimit({ name: 'auth.login', windowSec: 60, max: 100 }),
  validate({ body: LoginBody }),
  c.login,
);
docRoute({
  method: 'post',
  path: '/auth/login',
  tag: 'Auth',
  auth: false,
  summary: 'Log in (sets the HTTP-only jwt cookie)',
  description:
    'Limits: 100 requests/min per IP, and 5 failed attempts per email lock that email for 15 min ' +
    '(counted from the first failure; a successful login clears it). 429 responses carry a ' +
    'Retry-After header and details.retryAfterSec.',
  body: LoginBody,
  response: UserPayload,
  errors: [403, 429],
});

authRouter.post('/logout', c.logout);
docRoute({
  method: 'post',
  path: '/auth/logout',
  tag: 'Auth',
  auth: false,
  summary: 'Log out (clears the cookie)',
});

authRouter.get('/me', authenticate, c.me);
docRoute({
  method: 'get',
  path: '/auth/me',
  tag: 'Auth',
  summary: 'Current user and capabilities',
  response: MeDto,
});

authRouter.post(
  '/forgot-password',
  rateLimit({ name: 'auth.forgot', windowSec: 15 * 60, max: 5 }),
  validate({ body: ForgotPasswordBody }),
  c.forgotPassword,
);
docRoute({
  method: 'post',
  path: '/auth/forgot-password',
  tag: 'Auth',
  auth: false,
  errors: [429],
  summary: 'Email a password reset link (always returns 200)',
  body: ForgotPasswordBody,
});

authRouter.post(
  '/reset-password',
  rateLimit({ name: 'auth.reset', windowSec: 15 * 60, max: 10 }),
  validate({ body: ResetPasswordBody }),
  c.resetPassword,
);
docRoute({
  method: 'post',
  path: '/auth/reset-password',
  tag: 'Auth',
  auth: false,
  errors: [429],
  summary: 'Set a new password with a reset token (logs out all sessions)',
  body: ResetPasswordBody,
});

// =============================================================== /admin/users
export const adminUsersRouter = Router();
adminUsersRouter.use(authenticate, requirePermission('users.manage'));

adminUsersRouter.get('/', validate({ query: ListUsersQuery }), c.listUsers);
docRoute({
  method: 'get',
  path: '/admin/users',
  tag: 'Admin: users',
  errors: [403],
  summary: 'List users in my tenant',
  query: ListUsersQuery,
  response: pageOf(UserDto),
});

adminUsersRouter.post('/', validate({ body: AdminCreateUserBody }), c.createUser);
docRoute({
  method: 'post',
  path: '/admin/users',
  tag: 'Admin: users',
  successStatus: 201,
  errors: [403, 409],
  summary: 'Create a teacher, content admin or student',
  body: AdminCreateUserBody,
  response: UserDto,
});

adminUsersRouter.get('/:id', validate({ params: IdParams }), c.getUser);
docRoute({
  method: 'get',
  path: '/admin/users/:id',
  tag: 'Admin: users',
  errors: [403, 404],
  summary: 'Get one user',
  params: IdParams,
  response: UserDto,
});

adminUsersRouter.patch('/:id', validate({ params: IdParams, body: AdminUpdateUserBody }), c.updateUser);
docRoute({
  method: 'patch',
  path: '/admin/users/:id',
  tag: 'Admin: users',
  errors: [403, 404, 409],
  summary: 'Update name, role, status, grade or language',
  params: IdParams,
  body: AdminUpdateUserBody,
  response: UserDto,
});
