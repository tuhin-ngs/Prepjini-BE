import { Op, type Transaction, type WhereOptions } from 'sequelize';
import type { Ctx } from '../../shared/ctx';
import { Tenant } from './models/tenant.model';
import { User } from './models/user.model';
import type { Role, UserStatus } from '../../shared/enums';

/**
 * Identity repository. Functions that take `ctx` are tenant-scoped (spec §4.5).
 * The few unscoped lookups are named "...Global" / "...ForAuth" so they stand out in review:
 * they are only used by login/signup/token resolution, where no ctx exists yet.
 */

// ---------- tenants ----------
let platformTenantCache: Tenant | null = null;

/** The Prepjini platform tenant (cached). Throws if the seed has not run. */
export const getPlatformTenant = async (): Promise<Tenant> => {
  if (platformTenantCache) return platformTenantCache;
  const tenant = await Tenant.findOne({ where: { isPlatform: true } });
  if (!tenant) throw new Error('Platform tenant missing: run `npm run seed`');
  platformTenantCache = tenant;
  return tenant;
};

/** Test helper: the platform tenant is cached for the life of the process. */
export const resetPlatformTenantCache = () => {
  platformTenantCache = null;
};

// ---------- users: unscoped (auth only) ----------
export const findUserForAuth = (id: string) => User.findByPk(id);

/** Lookup by email across all tenants (login/signup only). */
export const findUserByEmailGlobal = (email: string) => User.findOne({ where: { email } });

/** id → full name for many users at once, any tenant (display only, e.g. audit log actors). */
export const findUserNamesGlobal = async (ids: string[]) => {
  if (!ids.length) return new Map<string, string>();
  const rows = await User.findAll({ where: { id: ids }, attributes: ['id', 'fullName'] });
  return new Map(rows.map((u) => [u.id, u.fullName]));
};

/**
 * Emails of active users with a role, any tenant (system alerts only, e.g. AI budget).
 * No tenant filter on purpose, so never use it for tenant-facing features. Users without an
 * email are dropped.
 */
/** A user's email by id across all tenants, or null. */
export const findUserEmailGlobal = async (id: string) =>
  (await User.findByPk(id, { attributes: ['email'] }))?.email ?? null;

export const findActiveEmailsByRole = async (role: Role) =>
  (await User.findAll({ where: { role, status: 'active' }, attributes: ['email'] }))
    .map((u) => u.email)
    .filter((e): e is string => !!e);

// ---------- users: tenant-scoped ----------
export const findUserById = (ctx: Ctx, id: string, t?: Transaction) =>
  User.findOne({ where: { id, tenantId: ctx.tenantId }, transaction: t });

export interface NewUser {
  tenantId: string;
  email: string;
  fullName: string;
  role: Role;
  passwordHash: string;
  grade?: number | null;
  preferredLanguage?: User['preferredLanguage'];
}

/** Insert a user (password already hashed by the service). */
export const createUser = (data: NewUser, t?: Transaction) =>
  User.create(
    {
      tenantId: data.tenantId,
      email: data.email,
      fullName: data.fullName,
      role: data.role,
      passwordHash: data.passwordHash,
      grade: data.grade ?? null,
      preferredLanguage: data.preferredLanguage ?? 'en',
    },
    { transaction: t },
  );

export interface UserFilters {
  role?: Role;
  status?: UserStatus;
  q?: string;
}

/** Keyset pagination on (created_at DESC, id DESC). Fetches limit + 1 rows. */
export const listUsers = (
  ctx: Ctx,
  filters: UserFilters,
  limit: number,
  after: { createdAt: string; id: string } | null,
) => {
  const and: WhereOptions[] = [{ tenantId: ctx.tenantId }];
  if (filters.role) and.push({ role: filters.role });
  if (filters.status) and.push({ status: filters.status });
  if (filters.q) {
    const like = `%${filters.q.replace(/[\\%_]/g, (m) => `\\${m}`)}%`;
    and.push({ [Op.or]: [{ fullName: { [Op.iLike]: like } }, { email: { [Op.iLike]: like } }] });
  }
  if (after) {
    and.push({
      [Op.or]: [
        { createdAt: { [Op.lt]: after.createdAt } },
        { createdAt: after.createdAt, id: { [Op.lt]: after.id } },
      ],
    });
  }
  return User.findAll({
    where: { [Op.and]: and },
    order: [
      ['createdAt', 'DESC'],
      ['id', 'DESC'],
    ],
    limit: limit + 1,
  });
};
