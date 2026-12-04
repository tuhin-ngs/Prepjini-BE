import crypto from 'crypto';
import bcrypt from 'bcryptjs';
import jwt from 'jsonwebtoken';
import { sequelize } from '../../config/db.config';
import { env } from '../../config/env';
import { logger } from '../../config/logger';
import { redis } from '../../config/redis';
import type { Ctx } from '../../shared/ctx';
import { enqueueEmail, maskEmail } from '../../shared/email';
import { failureLimit } from '../../shared/failureLimit';
import {
  AppError,
  conflict,
  ErrorCode,
  forbidden,
  notFound,
  unauthenticated,
  validationFailed,
} from '../../shared/errors';
import { decodeCursor, toPage, type Page } from '../../shared/pagination';
import { capabilitiesFor } from '../../shared/permissions';
import { audit } from '../admin/audit.service';
import type { User } from './models/user.model';
import * as repo from './repo';
import type {
  AdminCreateUserBody,
  AdminUpdateUserBody,
  ListUsersQuery,
  LoginBody,
  SignupBody,
  UserDto,
} from './schemas';

const BCRYPT_ROUNDS = 12;

/** Failed logins per email: after LOGIN_MAX_FAILURES within the window, login is locked until it ends. */
export const LOGIN_MAX_FAILURES = 5;
export const LOGIN_LOCK_WINDOW_SEC = 15 * 60;
const loginFailures = failureLimit({
  name: 'auth.login.email',
  max: LOGIN_MAX_FAILURES,
  windowSec: LOGIN_LOCK_WINDOW_SEC,
});
// Compared against when the email doesn't exist, so login takes the same time either way.
const DUMMY_HASH = bcrypt.hashSync('prepjini-dummy-password', BCRYPT_ROUNDS);

// ---------------------------------------------------------------- mapping
export const toUserDto = (u: User): UserDto => ({
  id: u.id,
  tenantId: u.tenantId,
  email: u.email,
  fullName: u.fullName,
  role: u.role,
  grade: u.grade ?? null,
  preferredLanguage: u.preferredLanguage,
  status: u.status,
  lastLoginAt: u.lastLoginAt ? u.lastLoginAt.toISOString() : null,
  createdAt: u.createdAt.toISOString(),
});

// ---------------------------------------------------------------- tokens
interface TokenClaims {
  sub: string;
  tid: string;
  iat: number;
}

/** Sign the session JWT (sub = user id, tid = tenant id). */
export const issueToken = (user: Pick<User, 'id' | 'tenantId'>) =>
  jwt.sign({ tid: user.tenantId }, env.JWT_SECRET, {
    subject: user.id,
    expiresIn: env.JWT_EXPIRES_IN as jwt.SignOptions['expiresIn'],
    algorithm: 'HS256',
  });

/**
 * Token -> current user. Used by the auth middleware on every request. Rejects tokens for
 * suspended/deleted users, a changed tenant, or issued before the last password change.
 */
export const resolveAuthUser = async (token: string): Promise<Express.AuthUser> => {
  let claims: TokenClaims;
  try {
    claims = jwt.verify(token, env.JWT_SECRET, { algorithms: ['HS256'] }) as TokenClaims;
  } catch {
    throw unauthenticated('Session expired or invalid, please log in again');
  }
  const user = await repo.findUserForAuth(claims.sub);
  if (!user || user.tenantId !== claims.tid)
    throw unauthenticated('Session expired or invalid, please log in again');
  if (user.status !== 'active') throw unauthenticated('This account is not active');
  if (user.passwordChangedAt && Math.floor(user.passwordChangedAt.getTime() / 1000) > claims.iat) {
    throw unauthenticated('Password was changed, please log in again');
  }
  return {
    id: user.id,
    tenantId: user.tenantId,
    role: user.role,
    email: user.email,
    fullName: user.fullName,
  };
};

// ---------------------------------------------------------------- tenants (for other modules)
/** True if the tenant is the Prepjini platform tenant (platform staff, not a school). */
export const isPlatformTenant = async (tenantId: string): Promise<boolean> =>
  (await repo.getPlatformTenant()).id === tenantId;

/**
 * Id of the Prepjini platform tenant (AI metering of shared-bank work).
 * Used when verifying a shared-bank question (owner tenant null) so its AI cost is still
 * charged to a tenant in the usage ledger.
 */
export const platformTenantId = async (): Promise<string> => (await repo.getPlatformTenant()).id;

/** Emails of active super admins, across all tenants (AI budget alerts, spec §6.8). */
export const superAdminEmails = (): Promise<string[]> => repo.findActiveEmailsByRole('super_admin');

/** Emails of every active content admin and super admin (question-request notifications). */
export const adminEmails = async (): Promise<string[]> => [
  ...new Set([
    ...(await repo.findActiveEmailsByRole('content_admin')),
    ...(await repo.findActiveEmailsByRole('super_admin')),
  ]),
];

/** One user's email (any tenant), or null. */
export const getUserEmail = async (id: string): Promise<string | null> => repo.findUserEmailGlobal(id);

/** id → full name for many users (for showing "who did it" in other modules). */
export const getUserNames = (ids: string[]): Promise<Map<string, string>> =>
  repo.findUserNamesGlobal([...new Set(ids)]);

// ---------------------------------------------------------------- auth flows
/** Student self-signup into the platform tenant. Teachers/admins are created by an admin. */
export const signup = async (input: SignupBody, ip?: string) => {
  const existing = await repo.findUserByEmailGlobal(input.email);
  if (existing) throw conflict('An account with this email already exists');

  const tenant = await repo.getPlatformTenant();
  const passwordHash = await bcrypt.hash(input.password, BCRYPT_ROUNDS);

  const user = await sequelize.transaction(async (t) => {
    const created = await repo.createUser(
      {
        tenantId: tenant.id,
        email: input.email,
        fullName: input.fullName,
        role: 'student',
        passwordHash,
        grade: input.grade,
        preferredLanguage: input.preferredLanguage,
      },
      t,
    );
    await audit.record(
      { tenantId: tenant.id, userId: created.id, ip },
      'user.signup',
      'user',
      created.id,
      null,
      toUserDto(created),
      {
        transaction: t,
      },
    );
    return created;
  });

  return { user: toUserDto(user), token: issueToken(user) };
};

/** Check email + password; returns the user and a token. Same error for unknown email and wrong password. */
export const login = async (input: LoginBody) => {
  // Per-email lock (5 failed logins → 15 min). Checked first, so a locked account gets 429 even
  // with the right password. The per-IP limit (100/min) is the rateLimit middleware on the route.
  await loginFailures.assertAllowed(input.email);

  const user = await repo.findUserByEmailGlobal(input.email);
  const ok = await bcrypt.compare(input.password, user?.passwordHash ?? DUMMY_HASH);
  if (!user || !user.passwordHash || !ok) {
    // unknown emails count too, so the lock never reveals whether an account exists
    await loginFailures.recordFailure(input.email);
    throw unauthenticated('Invalid email or password');
  }
  if (user.status !== 'active') throw forbidden('This account is not active. Please contact support.');

  await loginFailures.reset(input.email);
  user.lastLoginAt = new Date();
  await user.save({ fields: ['lastLoginAt'] });
  return { user: toUserDto(user), token: issueToken(user) };
};

/** Current user + their capabilities (GET /auth/me). */
export const me = async (authUser: Express.AuthUser) => {
  const user = await repo.findUserForAuth(authUser.id);
  if (!user) throw unauthenticated();
  return { user: toUserDto(user), capabilities: capabilitiesFor(user.role) };
};

const resetKey = (rawToken: string) =>
  `pwreset:${crypto.createHash('sha256').update(rawToken).digest('hex')}`;

/**
 * Always succeeds from the caller's point of view (no account enumeration). If the account
 * exists and is active, a one-time token (stored hashed in Redis, TTL PASSWORD_RESET_TTL_SEC)
 * is emailed by the worker.
 */
export const forgotPassword = async (email: string) => {
  const user = await repo.findUserByEmailGlobal(email);
  if (!user || user.status !== 'active' || !user.email) return;

  const rawToken = crypto.randomBytes(32).toString('base64url');
  await redis.set(resetKey(rawToken), user.id, 'EX', env.PASSWORD_RESET_TTL_SEC);
  const link = `${env.FE_RESET_PASSWORD_URL}?token=${encodeURIComponent(rawToken)}`;

  if (env.NODE_ENV === 'development') {
    // Lets you test the flow locally without an email provider or a running worker.
    logger.info(`[dev] password reset link for ${maskEmail(user.email)}: ${link}`);
  }
  try {
    await enqueueEmail({ template: 'password_reset', to: user.email, data: { name: user.fullName, link } });
  } catch (err) {
    logger.error('[auth] failed to enqueue password reset email', { error: (err as Error).message });
  }
};

/** Use a one-time reset token to set a new password; older sessions stop working. */
export const resetPassword = async (rawToken: string, newPassword: string, ip?: string) => {
  const userId = await redis.getdel(resetKey(rawToken));
  if (!userId) throw validationFailed('This reset link is invalid or has expired');

  const user = await repo.findUserForAuth(userId);
  if (!user || user.status !== 'active') throw validationFailed('This reset link is invalid or has expired');

  await sequelize.transaction(async (t) => {
    user.passwordHash = await bcrypt.hash(newPassword, BCRYPT_ROUNDS);
    user.passwordChangedAt = new Date(); // invalidates every token issued before now
    await user.save({ transaction: t });
    await audit.record(
      { tenantId: user.tenantId, userId: user.id, ip },
      'user.password_reset',
      'user',
      user.id,
      null,
      null,
      {
        transaction: t,
      },
    );
  });
};

// ---------------------------------------------------------------- admin: users
/** Admin creates a user in their own tenant (audited). */
export const adminCreateUser = async (ctx: Ctx, input: AdminCreateUserBody) => {
  if (input.role === 'super_admin' && ctx.role !== 'super_admin') throw forbidden();
  const existing = await repo.findUserByEmailGlobal(input.email);
  if (existing) throw conflict('An account with this email already exists');

  const passwordHash = await bcrypt.hash(input.password, BCRYPT_ROUNDS);
  const user = await sequelize.transaction(async (t) => {
    const created = await repo.createUser(
      {
        tenantId: ctx.tenantId,
        email: input.email,
        fullName: input.fullName,
        role: input.role,
        passwordHash,
        grade: input.grade,
        preferredLanguage: input.preferredLanguage,
      },
      t,
    );
    await audit.record(ctx, 'user.create', 'user', created.id, null, toUserDto(created), { transaction: t });
    return created;
  });
  return toUserDto(user);
};

/** One user of the admin's tenant, else 404. */
export const adminGetUser = async (ctx: Ctx, id: string) => {
  const user = await repo.findUserById(ctx, id);
  if (!user) throw notFound('User not found');
  return toUserDto(user);
};

/** Change name/role/status/grade/language; admins cannot change their own role or status (audited). */
export const adminUpdateUser = async (ctx: Ctx, id: string, patch: AdminUpdateUserBody) => {
  if (id === ctx.userId && (patch.role !== undefined || patch.status !== undefined)) {
    // Prevents an admin from locking themselves out or silently dropping their own role.
    throw new AppError(409, ErrorCode.CONFLICT, 'You cannot change your own role or status');
  }
  if (patch.role === 'super_admin' && ctx.role !== 'super_admin') throw forbidden();

  return sequelize.transaction(async (t) => {
    const user = await repo.findUserById(ctx, id, t);
    if (!user) throw notFound('User not found');
    const before = toUserDto(user);

    if (patch.fullName !== undefined) user.fullName = patch.fullName;
    if (patch.role !== undefined) user.role = patch.role;
    if (patch.status !== undefined) user.status = patch.status;
    if (patch.grade !== undefined) user.grade = patch.grade;
    if (patch.preferredLanguage !== undefined) user.preferredLanguage = patch.preferredLanguage;
    await user.save({ transaction: t });

    const after = toUserDto(user);
    const action =
      patch.role !== undefined && patch.role !== before.role ? 'user.role_change' : 'user.update';
    await audit.record(ctx, action, 'user', user.id, before, after, { transaction: t });
    return after;
  });
};

/** Paged list of the admin's tenant users with filters. */
export const adminListUsers = async (ctx: Ctx, query: ListUsersQuery): Promise<Page<UserDto>> => {
  const after = decodeCursor<{ c: string; i: string }>(query.cursor);
  const rows = await repo.listUsers(
    ctx,
    { role: query.role, status: query.status, q: query.q },
    query.limit,
    after ? { createdAt: after.c, id: after.i } : null,
  );
  return toPage(rows, query.limit, toUserDto, (u) => ({ c: u.createdAt.toISOString(), i: u.id }));
};
