import { describe, expect, it } from 'vitest';
import { CAPABILITIES, ROLE_CAPABILITIES, can, capabilitiesFor } from '../../src/shared/permissions';
import { ROLES } from '../../src/shared/enums';

describe('permissions map (spec §3.2)', () => {
  it('only references known capabilities', () => {
    for (const role of ROLES) {
      for (const cap of ROLE_CAPABILITIES[role]) expect(CAPABILITIES).toContain(cap);
    }
  });

  it('super admin can do everything', () => {
    for (const cap of CAPABILITIES) expect(can('super_admin', cap)).toBe(true);
  });

  it.each([
    // [role, capability, expected]
    ['content_admin', 'taxonomy.manage', true],
    ['teacher', 'taxonomy.manage', false],
    ['teacher', 'taxonomy.propose', true],
    ['student', 'taxonomy.propose', false],
    ['teacher', 'ai.generate', false],
    ['content_admin', 'ai.generate', true],
    ['student', 'ai.generate', false],
    ['teacher', 'ai.seed', false],
    ['content_admin', 'ai.seed', true],
    ['teacher', 'question.approve', false],
    ['content_admin', 'question.approve', true],
    ['teacher', 'admin.ai_usage_own', false],
    ['teacher', 'paper.manage', true],
    ['teacher', 'request.create', true],
    ['teacher', 'request.manage', false],
    ['content_admin', 'paper.manage', true],
    ['content_admin', 'request.manage', true],
    ['content_admin', 'request.create', false],
    ['student', 'paper.manage', false],
    ['teacher', 'question.admin_verify', false],
    ['content_admin', 'question.admin_verify', true],
    ['teacher', 'question.review_queue', false],
    ['teacher', 'question.edit_published', false],
    ['student', 'question.report', true],
    ['student', 'question.view_bank', false],
    ['content_admin', 'class.manage', false],
    ['content_admin', 'assignment.manage', false],
    ['student', 'assignment.take', true],
    ['teacher', 'assignment.take', false],
    ['content_admin', 'admin.settings', false],
    ['content_admin', 'admin.billing', false],
    ['content_admin', 'users.manage', false],
    ['teacher', 'users.manage', false],
    ['student', 'users.manage', false],
  ] as const)('%s → %s = %s', (role, cap, expected) => {
    expect(can(role, cap)).toBe(expected);
  });

  it('capabilitiesFor returns a copy', () => {
    const caps = capabilitiesFor('student');
    caps.push('users.manage');
    expect(can('student', 'users.manage')).toBe(false);
  });
});
