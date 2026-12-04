import { describe, expect, it } from 'vitest';
import { staticChecks, type CheckItem } from '../../src/modules/generation/staticChecks';
import {
  canSee,
  canWrite,
  decideReview,
  highlightRanges,
  ownerFor,
  type Actor,
  type QuestionLike,
} from '../../src/modules/questionbank/rules';

const PLATFORM = 'platform-tenant';
const SCHOOL = 'school-tenant';
const actor = (role: Actor['role'], over: Partial<Actor> = {}): Actor => ({
  userId: `${role}-1`,
  tenantId: PLATFORM,
  role,
  isPlatform: true,
  ...over,
});
const q = (over: Partial<QuestionLike> = {}): QuestionLike => ({
  status: 'published',
  createdBy: 'someone',
  ownerTenantId: null,
  retiredReason: null,
  adminVerified: false,
  ...over,
});

const teacher = actor('teacher');
const admin = actor('content_admin');
const schoolTeacher = actor('teacher', { userId: 'st', tenantId: SCHOOL, isPlatform: false });

describe('visibility and write scope', () => {
  it('teachers see published + own; admins see everything in scope', () => {
    expect(canSee(q(), teacher)).toBe(true);
    expect(canSee(q({ status: 'needs_review' }), teacher)).toBe(false);
    expect(canSee(q({ status: 'needs_review', createdBy: teacher.userId }), teacher)).toBe(true);
    expect(canSee(q({ status: 'rejected' }), admin)).toBe(true);
  });

  it('school questions are private to the school; the shared bank is visible to all', () => {
    const schoolQ = q({ ownerTenantId: SCHOOL });
    expect(canSee(schoolQ, schoolTeacher)).toBe(true);
    expect(canSee(schoolQ, teacher)).toBe(false); // platform staff too
    expect(canSee(schoolQ, actor('teacher', { tenantId: 'other-school', isPlatform: false }))).toBe(false);
    expect(canSee(q(), schoolTeacher)).toBe(true);
  });

  it('shared bank is written by platform staff only; school questions by that school', () => {
    expect(canWrite(q(), admin)).toBe(true);
    expect(canWrite(q(), schoolTeacher)).toBe(false);
    expect(canWrite(q({ ownerTenantId: SCHOOL }), schoolTeacher)).toBe(true);
    expect(canWrite(q({ ownerTenantId: SCHOOL }), admin)).toBe(false);
  });

  it('new questions: platform → shared bank, school → school', () => {
    expect(ownerFor(admin)).toBeNull();
    expect(ownerFor(schoolTeacher)).toBe(SCHOOL);
  });
});

describe('review transitions (spec §6.7)', () => {
  const ok = (r: ReturnType<typeof decideReview>) => (r.ok ? r.to : r.kind);

  it('approve: admins only (auto_verified or needs_review); teachers never publish', () => {
    expect(ok(decideReview('approve', q({ status: 'auto_verified' }), teacher))).toBe('forbidden');
    expect(ok(decideReview('approve', q({ status: 'needs_review' }), teacher))).toBe('forbidden');
    expect(ok(decideReview('approve', q({ status: 'auto_verified' }), admin))).toBe('published');
    expect(ok(decideReview('approve', q({ status: 'needs_review' }), admin))).toBe('published');
    expect(ok(decideReview('approve', q({ status: 'generated' }), admin))).toBe('conflict');
    expect(ok(decideReview('approve', q({ status: 'published' }), admin))).toBe('conflict');
  });

  it('reject (admins only) from generated / auto_verified / needs_review only', () => {
    for (const status of ['generated', 'auto_verified', 'needs_review'] as const) {
      expect(ok(decideReview('reject', q({ status }), admin))).toBe('rejected');
      expect(ok(decideReview('reject', q({ status }), teacher))).toBe('forbidden');
    }
    expect(ok(decideReview('reject', q({ status: 'published' }), admin))).toBe('conflict');
  });

  it('admin_verify: admins, published, once', () => {
    expect(decideReview('admin_verify', q(), admin)).toEqual({
      ok: true,
      to: 'published',
      adminVerified: true,
    });
    expect(ok(decideReview('admin_verify', q(), teacher))).toBe('forbidden');
    expect(ok(decideReview('admin_verify', q({ adminVerified: true }), admin))).toBe('conflict');
  });

  it('retire: published by admins; drafts by their author or admins', () => {
    expect(ok(decideReview('retire', q(), admin))).toBe('retired');
    expect(ok(decideReview('retire', q(), teacher))).toBe('forbidden');
    expect(
      ok(decideReview('retire', q({ status: 'needs_review', createdBy: teacher.userId }), teacher)),
    ).toBe('retired');
    expect(ok(decideReview('retire', q({ status: 'needs_review' }), teacher))).toBe('forbidden');
    expect(ok(decideReview('retire', q({ status: 'retired' }), admin))).toBe('conflict');
  });

  it('restore: admins, not superseded versions', () => {
    expect(ok(decideReview('restore', q({ status: 'retired', retiredReason: 'bad' }), admin))).toBe(
      'published',
    );
    expect(ok(decideReview('restore', q({ status: 'retired', retiredReason: 'superseded' }), admin))).toBe(
      'conflict',
    );
    expect(ok(decideReview('restore', q({ status: 'retired' }), teacher))).toBe('forbidden');
  });

  it('students can do nothing', () => {
    expect(ok(decideReview('approve', q({ status: 'auto_verified' }), actor('student')))).toBe('forbidden');
  });
});

describe('highlightRanges', () => {
  it('finds all case-insensitive matches', () => {
    expect(highlightRanges('Tan and TAN and tangent', 'tan')).toEqual([
      { start: 0, end: 3 },
      { start: 8, end: 11 },
      { start: 16, end: 19 },
    ]);
  });
  it('escapes regex characters', () => {
    expect(highlightRanges('a (b) c', '(b)')).toEqual([{ start: 2, end: 5 }]);
  });
});

describe('staticChecks (spec §6.6, BE stub of the AI-owned checks)', () => {
  const good: CheckItem = {
    language: 'en',
    stem: 'What is the value of $\\tan 45^\\circ$?',
    explanation: 'By definition, tan 45° equals one because opposite equals adjacent.',
    options: [
      { content: '1', isCorrect: true },
      { content: '0', isCorrect: false },
      { content: '$\\sqrt{3}$', isCorrect: false },
      { content: 'Undefined', isCorrect: false },
    ],
  };
  const rules = (item: CheckItem) => staticChecks(item).errors.map((e) => `${e.rule}:${e.field}`);

  it('passes a good question', () => {
    expect(staticChecks(good)).toEqual({ ok: true, errors: [] });
  });

  it('schema: 4 options, 1 correct', () => {
    expect(rules({ ...good, options: good.options.slice(0, 3) })).toContain('schema:options');
    expect(rules({ ...good, options: good.options.map((o) => ({ ...o, isCorrect: true })) })).toContain(
      'schema:options',
    );
  });

  it('lengths', () => {
    expect(rules({ ...good, stem: 'Too short' })).toContain('length:stem');
    expect(rules({ ...good, explanation: 'short' })).toContain('length:explanation');
  });

  it('maths must render', () => {
    expect(rules({ ...good, stem: 'What is $\\frac{1}{$ here, really?' })).toContain('katex:stem');
  });

  it('options must differ after normalisation', () => {
    const options = [...good.options];
    options[3] = { content: '  0 ', isCorrect: false };
    expect(rules({ ...good, options })).toContain('distinct_options:options.3');
  });

  it('banned phrases, English and Hindi', () => {
    const options = [...good.options];
    options[3] = { content: 'None of the above', isCorrect: false };
    expect(rules({ ...good, options })).toContain('banned_phrase:options.3');
    options[3] = { content: 'इनमें से कोई नहीं', isCorrect: false };
    expect(rules({ ...good, options })).toContain('banned_phrase:options.3');
  });

  it('script: Hindi must be Devanagari, English must be Latin', () => {
    expect(rules({ ...good, language: 'hi' })).toContain('script:stem');
    const hindi: CheckItem = {
      language: 'hi',
      stem: '$\\tan 45^\\circ$ का मान क्या है?',
      explanation: 'परिभाषा के अनुसार, सम्मुख भुजा और आसन्न भुजा बराबर होने पर मान एक होता है।',
      options: [
        { content: 'एक', isCorrect: true },
        { content: 'शून्य', isCorrect: false },
        { content: 'दो', isCorrect: false },
        { content: 'अपरिभाषित', isCorrect: false },
      ],
    };
    expect(staticChecks(hindi).ok).toBe(true);
    expect(rules({ ...hindi, language: 'en' })).toContain('script:stem');
  });
});
