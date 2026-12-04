import type { QuestionStatus, ReviewAction, Role } from '../../shared/enums';
import { can, type Capability } from '../../shared/permissions';

/**
 * Pure question-bank rules (spec §6.7, US-3.1/3.3/3.4, BE-plan S1). Unit-tested, no DB.
 *
 * Ownership: owner_tenant_id NULL = shared platform bank (written by platform staff);
 * otherwise the question belongs to that school and is visible only inside it.
 */
export interface Actor {
  userId: string;
  tenantId: string;
  role: Role;
  isPlatform: boolean; // user belongs to the Prepjini platform tenant
}

/** The question fields the rules need (a Question model row fits). */
export interface QuestionLike {
  status: QuestionStatus;
  createdBy: string | null;
  ownerTenantId: string | null;
  retiredReason: string | null;
  adminVerified: boolean;
}

/** Statuses that are edited in place (no new version). */
export const UNPUBLISHED: readonly QuestionStatus[] = [
  'generated',
  'needs_review',
  'auto_verified',
  'rejected',
];

/** Content admin / super admin. */
export const isAdmin = (a: Actor) => can(a.role, 'question.admin_verify');

/** Shared bank or my tenant's own questions. */
export const inScope = (q: Pick<QuestionLike, 'ownerTenantId'>, a: Actor) =>
  q.ownerTenantId === null || q.ownerTenantId === a.tenantId;

/** Bank visibility (US-3.3): admins see everything in scope; teachers see published + their own. */
export const canSee = (q: QuestionLike, a: Actor) =>
  inScope(q, a) && (isAdmin(a) || q.status === 'published' || q.createdBy === a.userId);

/** Who may change a question at all: shared bank → platform staff; school question → that school. */
export const canWrite = (q: Pick<QuestionLike, 'ownerTenantId'>, a: Actor) =>
  q.ownerTenantId === null ? a.isPlatform : q.ownerTenantId === a.tenantId;

/** owner_tenant_id for a new question authored by this actor. */
export const ownerFor = (a: Actor): string | null => (a.isPlatform ? null : a.tenantId);

// ------------------------------------------------------------------ review transitions
export type ReviewDecision =
  | { ok: true; to: QuestionStatus; adminVerified?: boolean }
  | { ok: false; kind: 'forbidden' | 'conflict'; message: string };

/** Capability each review action needs (checked before the status rules). */
export const ACTION_CAPABILITY: Record<Exclude<ReviewAction, 'edit'>, Capability> = {
  approve: 'question.approve',
  reject: 'question.approve',
  admin_verify: 'question.admin_verify',
  retire: 'question.retire',
  restore: 'question.admin_verify',
};

const deny = (message: string): ReviewDecision => ({ ok: false, kind: 'forbidden', message });
const conflict = (message: string): ReviewDecision => ({ ok: false, kind: 'conflict', message });

/** spec §6.7 status lifecycle. Assumes canSee + canWrite were already checked. */
export const decideReview = (
  action: Exclude<ReviewAction, 'edit'>,
  q: QuestionLike,
  a: Actor,
): ReviewDecision => {
  if (!can(a.role, ACTION_CAPABILITY[action])) return deny('You do not have permission to do this');
  const admin = isAdmin(a);

  switch (action) {
    // Only admins publish. A teacher's own question (auto_verified or needs_review) always waits
    // for an admin; the AI verdict is only a hint for that admin.
    case 'approve':
      if (!admin) return deny('Only content admins can publish questions');
      if (q.status === 'auto_verified' || q.status === 'needs_review') return { ok: true, to: 'published' };
      return conflict(`A ${q.status} question cannot be approved`);

    case 'reject':
      if (!admin) return deny('Only content admins can reject questions');
      if (['generated', 'auto_verified', 'needs_review'].includes(q.status))
        return { ok: true, to: 'rejected' };
      return conflict(`A ${q.status} question cannot be rejected`);

    case 'admin_verify':
      if (q.status !== 'published') return conflict('Only published questions can be admin-verified');
      if (q.adminVerified) return conflict('This question is already admin-verified');
      return { ok: true, to: 'published', adminVerified: true };

    case 'retire':
      if (q.status === 'retired') return conflict('This question is already retired');
      if (q.status === 'published')
        return admin
          ? { ok: true, to: 'retired' }
          : deny('Only content admins can retire published questions');
      // unpublished draft: its author or an admin
      return admin || q.createdBy === a.userId
        ? { ok: true, to: 'retired' }
        : deny('Teachers can only retire their own drafts');

    case 'restore':
      if (q.status !== 'retired') return conflict('Only retired questions can be restored');
      if (q.retiredReason === 'superseded')
        return conflict('This is an old version; a newer version replaced it');
      return { ok: true, to: 'published' };
  }
};

// ------------------------------------------------------------------ search highlights
/** All case-insensitive matches of `q` in `text`, as UTF-16 [start, end) ranges. */
export const highlightRanges = (text: string, q: string): { start: number; end: number }[] => {
  const needle = q.trim();
  if (!needle) return [];
  const re = new RegExp(needle.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'giu');
  return [...text.matchAll(re)].map((m) => ({ start: m.index!, end: m.index! + m[0].length }));
};
