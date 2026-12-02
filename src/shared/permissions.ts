import type { Role } from './enums';

/**
 * Static role → capability map (spec §3.2).
 *
 * This file is mirrored by the FE (src/lib/permissions.ts) ONLY to hide controls.
 * The server is the only place permissions are enforced (requirePermission middleware).
 *
 * "Own …" rules from the matrix (teacher retires own drafts, manages own classes, sees own
 * usage) are capability + ownership: the route requires the capability and the service
 * checks ownership.
 */
export const CAPABILITIES = [
  // taxonomy
  'taxonomy.manage', // create / edit / archive nodes
  'taxonomy.propose', // propose a missing node
  // AI generation
  'ai.generate', // trigger generation for a bucket (teacher: within quota)
  'ai.seed', // bulk seed jobs
  // question bank
  'question.author', // author or import
  'question.approve', // approve (teacher: auto_verified only, enforced in service)
  'question.admin_verify',
  'question.review_queue', // needs-review / reported / auto-flagged queue
  'question.retire', // teacher: own drafts only, enforced in service
  'question.edit_published', // creates a new version
  'question.report',
  'question.view_bank', // browse/search with answers visible
  // classes & assignments
  'class.manage', // teacher: own classes
  'assignment.manage', // teacher: own assignments
  'assignment.take',
  'assignment.preview',
  // practice & analytics
  'practice.use', // students: still gated by entitlement
  'practice.preview',
  'analytics.view_all',
  'analytics.view_questions',
  'analytics.view_own_classes',
  'analytics.view_own',
  // admin
  'admin.billing', // plans, subscriptions, overrides
  'admin.settings', // AI budgets, pool multipliers, banned phrases
  'admin.audit_log',
  'admin.ai_usage_all',
  'admin.ai_usage_own',
  'users.manage', // create teachers / content admins, change roles and status
] as const;

export type Capability = (typeof CAPABILITIES)[number];

const ALL: readonly Capability[] = CAPABILITIES;

/** Which capabilities each role has (spec §3.2). To grant one, add it to the role's list. */
export const ROLE_CAPABILITIES: Record<Role, readonly Capability[]> = {
  super_admin: ALL,
  content_admin: [
    'taxonomy.manage',
    'taxonomy.propose',
    'ai.generate',
    'ai.seed',
    'question.author',
    'question.approve',
    'question.admin_verify',
    'question.review_queue',
    'question.retire',
    'question.edit_published',
    'question.report',
    'question.view_bank',
    'practice.preview',
    'analytics.view_questions',
    'admin.ai_usage_all',
  ],
  teacher: [
    'taxonomy.propose',
    'ai.generate',
    'question.author',
    'question.approve',
    'question.retire',
    'question.report',
    'question.view_bank',
    'class.manage',
    'assignment.manage',
    'assignment.preview',
    'practice.preview',
    'analytics.view_own_classes',
    'admin.ai_usage_own',
  ],
  student: ['question.report', 'assignment.take', 'practice.use', 'analytics.view_own'],
};

const lookup: Record<Role, ReadonlySet<Capability>> = {
  super_admin: new Set(ROLE_CAPABILITIES.super_admin),
  content_admin: new Set(ROLE_CAPABILITIES.content_admin),
  teacher: new Set(ROLE_CAPABILITIES.teacher),
  student: new Set(ROLE_CAPABILITIES.student),
};

/** Does this role have this capability? (Routes use requirePermission; services use can().) */
export const can = (role: Role, capability: Capability): boolean => lookup[role]?.has(capability) ?? false;

/** All capabilities of a role (returned by /auth/me so the FE can hide buttons). */
export const capabilitiesFor = (role: Role): Capability[] => [...(lookup[role] ?? [])];
