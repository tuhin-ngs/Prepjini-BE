import { z } from '../../shared/zod';
import { LANGUAGES, ROLES, USER_STATUSES } from '../../shared/enums';
import { pageQuery } from '../../shared/pagination';

// bcrypt only uses the first 72 bytes of a password, so cap the length.
const password = z.string().min(8, 'Password must be at least 8 characters').max(72);
const email = z
  .email()
  .max(254)
  .transform((v) => v.trim().toLowerCase());
const fullName = z.string().trim().min(2).max(120);
const grade = z.number().int().min(1).max(12);

// ---------- DTOs (what the API returns) ----------
export const UserDto = z
  .object({
    id: z.uuid(),
    tenantId: z.uuid(),
    email: z.string().nullable(),
    fullName: z.string(),
    role: z.enum(ROLES),
    grade: z.number().int().nullable(),
    preferredLanguage: z.enum(LANGUAGES),
    status: z.enum(USER_STATUSES),
    lastLoginAt: z.string().nullable(),
    createdAt: z.string(),
  })
  .openapi('User');
export type UserDto = z.infer<typeof UserDto>;

export const MeDto = z
  .object({
    user: UserDto,
    capabilities: z.array(z.string()).openapi({ description: 'For hiding UI only; the server enforces.' }),
  })
  .openapi('Me');

// ---------- auth ----------
export const SignupBody = z
  .object({
    fullName,
    email,
    password,
    grade: grade.optional(),
    preferredLanguage: z.enum(LANGUAGES).optional(),
  })
  .openapi('SignupBody');
export type SignupBody = z.infer<typeof SignupBody>;

export const LoginBody = z.object({ email, password: z.string().min(1).max(200) }).openapi('LoginBody');
export type LoginBody = z.infer<typeof LoginBody>;

export const ForgotPasswordBody = z.object({ email }).openapi('ForgotPasswordBody');

export const ResetPasswordBody = z
  .object({ token: z.string().min(20).max(200), password })
  .openapi('ResetPasswordBody');

// ---------- admin users ----------
export const AdminCreateUserBody = z
  .object({
    fullName,
    email,
    password,
    role: z.enum(ROLES),
    grade: grade.optional(),
    preferredLanguage: z.enum(LANGUAGES).optional(),
  })
  .openapi('AdminCreateUserBody');
export type AdminCreateUserBody = z.infer<typeof AdminCreateUserBody>;

export const AdminUpdateUserBody = z
  .object({
    fullName: fullName.optional(),
    role: z.enum(ROLES).optional(),
    status: z.enum(USER_STATUSES).optional(),
    grade: grade.nullable().optional(),
    preferredLanguage: z.enum(LANGUAGES).optional(),
  })
  .refine((v) => Object.keys(v).length > 0, { message: 'Nothing to update' })
  .openapi('AdminUpdateUserBody');
export type AdminUpdateUserBody = z.infer<typeof AdminUpdateUserBody>;

export const ListUsersQuery = pageQuery
  .extend({
    role: z.enum(ROLES).optional(),
    status: z.enum(USER_STATUSES).optional(),
    q: z.string().trim().min(1).max(100).optional().openapi({ description: 'Search name or email' }),
  })
  .openapi('ListUsersQuery');
export type ListUsersQuery = z.infer<typeof ListUsersQuery>;

export const IdParams = z.object({ id: z.uuid() });
