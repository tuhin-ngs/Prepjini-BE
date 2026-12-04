/**
 * S1 part C: question bank against real Postgres + Redis.
 * WARNING: truncates every table in the configured database (DB_NAME must end with _test).
 */
import request from 'supertest';
import bcrypt from 'bcryptjs';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { env } from '../../src/config/env';
import { closeRedis, connectRedis, redis } from '../../src/config/redis';
import { closeQueues } from '../../src/config/queue.config';
import { sequelize } from '../../src/config/db.config';
import { closeDb, initDb, models } from '../../src/db';
import { createApp } from '../../src/app';
import { resetPlatformTenantCache } from '../../src/modules/identity/repo';
import { insertGeneratedBatch } from '../../src/modules/questionbank/service';

const { Tenant, User, TaxonomyNode, Question, QuestionReport, AuditLog } = models;
const app = createApp();
const PASSWORD = 'Passw0rd!123';

type Agent = ReturnType<typeof request.agent>;
const agents = {} as Record<'admin' | 'teacher' | 'teacher2' | 'student' | 'schoolTeacher', Agent>;
const userIds = {} as Record<string, string>;
let subjectId: string;
let subtopicId: string;
let archivedSubtopicId: string;
let platformId: string;

const login = async (email: string) => {
  const agent = request.agent(app);
  const res = await agent.post('/api/v1/auth/login').send({ email, password: PASSWORD });
  expect(res.status).toBe(200);
  return agent;
};

let n = 0;
/** A valid English question body; each call gets a different stem (no accidental duplicates). */
const body = (over: Record<string, unknown> = {}) => {
  n++;
  return {
    subtopicId,
    language: 'en',
    difficulty: 2,
    stem: `A tower casts a shadow of ${n} m when the angle of elevation is $45^\\circ$. How tall is it?`,
    explanation: 'Since $\\tan 45^\\circ = 1$, the height equals the length of the shadow.',
    options: [
      { content: `${n} m`, isCorrect: true, rationale: 'tan 45° = 1' },
      { content: `${n * 2} m`, isCorrect: false },
      { content: `${n + 0.5} m`, isCorrect: false },
      { content: `$${n}\\sqrt{3}$ m`, isCorrect: false },
    ],
    tags: ['trig'],
    ...over,
  };
};

const author = async (agent: Agent, over: Record<string, unknown> = {}) => {
  const res = await agent.post('/api/v1/questions').send(body(over));
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  return res.body.payload as { id: string; status: string; ownerTenantId: string | null; version: number };
};
const review = (agent: Agent, id: string, action: string, comment?: string) =>
  agent.post(`/api/v1/questions/${id}/review`).send({ action, comment });
const setStatus = (id: string, status: string) => Question.update({ status } as never, { where: { id } });

beforeAll(async () => {
  if (!env.DB_NAME.endsWith('_test'))
    throw new Error(`Refusing to run: DB_NAME=${env.DB_NAME} must end with _test`);
  await connectRedis();
  await redis.flushdb();
  await initDb({ sync: true });
  await sequelize.query(
    `TRUNCATE audit_log, question_reports, question_reviews, question_options, questions, taxonomy_nodes, users, tenants RESTART IDENTITY CASCADE`,
  );
  resetPlatformTenantCache();

  const platform = await Tenant.create({ name: 'Prepjini', slug: 'prepjini', isPlatform: true });
  const school = await Tenant.create({ name: 'School', slug: 'school' });
  platformId = platform.id;
  const users: [string, string, 'content_admin' | 'teacher' | 'student'][] = [
    ['admin', platform.id, 'content_admin'],
    ['teacher', platform.id, 'teacher'],
    ['teacher2', platform.id, 'teacher'],
    ['student', platform.id, 'student'],
    ['schoolTeacher', school.id, 'teacher'],
  ];
  for (const [key, tenantId, role] of users) {
    const u = await User.create({
      tenantId,
      email: `${key.toLowerCase()}@test.local`,
      fullName: key,
      role,
      passwordHash: await bcrypt.hash(PASSWORD, 4),
    });
    userIds[key] = u.id;
    agents[key as keyof typeof agents] = await login(`${key.toLowerCase()}@test.local`);
  }

  const mk = (parentId: string | null, level: string, name: string, path: string, extra = {}) =>
    TaxonomyNode.create({
      parentId,
      level,
      name,
      slug: name,
      path,
      grades: [10],
      languages: ['en', 'hi'],
      ...extra,
    } as never);
  const subject = await mk(null, 'subject', 'maths', 'maths');
  const chapter = await mk(subject.id, 'chapter', 'trig', 'maths.trig');
  const topic = await mk(chapter.id, 'topic', 'heights', 'maths.trig.heights');
  const sub = await mk(topic.id, 'subtopic', 'elevation', 'maths.trig.heights.elevation');
  const archived = await mk(topic.id, 'subtopic', 'old', 'maths.trig.heights.old', { status: 'archived' });
  subjectId = subject.id;
  subtopicId = sub.id;
  archivedSubtopicId = archived.id;
});

afterAll(async () => {
  await closeQueues();
  await closeRedis();
  await closeDb();
});

describe('author (US-3.2)', () => {
  // AI_VERIFY_INLINE + fake provider: the fake verifier cannot solve this tower question, so
  // it reports no_correct_option → needs_review (the S1 stub gave {skipped: true} instead).
  // (The fake verifier only solves "$a + b$" stems; for anything else it answers "none".)
  it('teacher authors → shared bank, v1, goes to needs_review after AI verification', async () => {
    const res = await agents.teacher.post('/api/v1/questions').send(body());
    expect(res.status).toBe(201);
    const q = res.body.payload;
    expect(q).toMatchObject({
      status: 'needs_review',
      ownerTenantId: null,
      version: 1,
      rootQuestionId: q.id,
      source: 'teacher',
      createdBy: userIds.teacher,
    });
    // A real verification JSON is stored: which model/prompt checked it, the key (option 0),
    // no match with the verifier's answer, and the blocking issue that sent it to review.
    expect(q.verification).toMatchObject({
      model: 'fake-verify',
      promptVersion: 'v1',
      keyIndex: 0,
      match: false,
      issues: ['no_correct_option'],
    });
    expect(q.options).toHaveLength(4);
    expect(q.options.filter((o: { isCorrect: boolean }) => o.isCorrect)).toHaveLength(1);
  });

  it('HTML is stripped on save', async () => {
    const q = await author(agents.teacher, {
      stem: 'Find the height of the <b>tower</b> <script>alert(1)</script>when $\\theta = 30^\\circ$.',
    });
    const full = await agents.teacher.get(`/api/v1/questions/${q.id}`);
    expect(full.body.payload.stem).toBe('Find the height of the tower when $\\theta = 30^\\circ$.');
  });

  it('an identical question (options shuffled, different case) → 409 with duplicateOf', async () => {
    const first = body();
    const created = await agents.teacher.post('/api/v1/questions').send(first);
    const dup = {
      ...first,
      stem: first.stem.toUpperCase().replace('$45^\\CIRC$', '$45^\\circ$'),
      options: [...first.options].reverse(),
    };
    const res = await agents.teacher.post('/api/v1/questions').send(dup);
    expect(res.status).toBe(409);
    expect(res.body.details).toEqual({ duplicateOf: created.body.payload.id });
  });

  it('invalid maths → 400 with per-field details', async () => {
    const res = await agents.teacher
      .post('/api/v1/questions')
      .send(body({ stem: 'Broken maths here $\\frac{1}{$ ok?' }));
    expect(res.status).toBe(400);
    expect(res.body.details).toEqual(
      expect.arrayContaining([expect.objectContaining({ rule: 'katex', field: 'stem' })]),
    );
  });

  it('two correct options → 400; archived subtopic → 409; language not allowed → 400', async () => {
    const twoCorrect = body();
    twoCorrect.options[1]!.isCorrect = true;
    expect((await agents.teacher.post('/api/v1/questions').send(twoCorrect)).status).toBe(400);
    expect(
      (await agents.teacher.post('/api/v1/questions').send(body({ subtopicId: archivedSubtopicId }))).status,
    ).toBe(409);
    expect((await agents.teacher.post('/api/v1/questions').send(body({ language: 'sa' }))).status).toBe(400);
  });

  it('students cannot use the bank', async () => {
    expect((await agents.student.get('/api/v1/questions')).status).toBe(403);
    expect((await agents.student.post('/api/v1/questions').send(body())).status).toBe(403);
  });
});

describe('visibility (US-3.3)', () => {
  it("a teacher cannot see another teacher's draft; admins can", async () => {
    const q = await author(agents.teacher);
    expect((await agents.teacher2.get(`/api/v1/questions/${q.id}`)).status).toBe(404);
    expect((await agents.admin.get(`/api/v1/questions/${q.id}`)).status).toBe(200);
    const list = await agents.teacher2.get('/api/v1/questions?limit=100');
    expect(list.body.payload.items.map((i: { id: string }) => i.id)).not.toContain(q.id);
  });

  it('school questions are private to the school; schools see the shared published bank', async () => {
    const schoolQ = await author(agents.schoolTeacher);
    expect(schoolQ.ownerTenantId).not.toBeNull();
    expect((await agents.admin.get(`/api/v1/questions/${schoolQ.id}`)).status).toBe(404);

    const shared = await author(agents.teacher);
    await review(agents.admin, shared.id, 'approve').expect(200);
    expect((await agents.schoolTeacher.get(`/api/v1/questions/${shared.id}`)).status).toBe(200);

    // but a school teacher cannot approve/edit shared-bank questions
    const auto = await author(agents.teacher);
    await setStatus(auto.id, 'published');
    expect((await review(agents.schoolTeacher, auto.id, 'retire', 'x')).status).toBe(403);
  });
});

describe('review (spec §6.7, US-3.1)', () => {
  it('teacher cannot publish needs_review; admin can', async () => {
    const q = await author(agents.teacher);
    expect((await review(agents.teacher, q.id, 'approve')).status).toBe(403);
    const res = await review(agents.admin, q.id, 'approve');
    expect(res.status).toBe(200);
    expect(res.body.payload).toMatchObject({ status: 'published', approvedBy: userIds.admin });
    expect((await agents.teacher2.get(`/api/v1/questions/${q.id}`)).status).toBe(200); // now shared
  });

  // Only admins publish: even an AI-verified (auto_verified) teacher question waits for an admin.
  it('teacher cannot approve auto_verified; admin approves it as human-verified', async () => {
    const q = await author(agents.teacher);
    await setStatus(q.id, 'auto_verified');
    expect((await review(agents.teacher, q.id, 'approve')).status).toBe(403);
    const res = await review(agents.admin, q.id, 'approve');
    expect(res.status).toBe(200);
    expect(res.body.payload).toMatchObject({
      status: 'published',
      verifiedVia: 'human',
      verifiedModel: null,
      approvedBy: userIds.admin,
      approvedByName: 'admin',
    });
  });

  it('auto_verified teacher questions are in the review queue as teacher_submitted', async () => {
    const q = await author(agents.teacher);
    await setStatus(q.id, 'auto_verified');
    const queue = await agents.admin.get('/api/v1/review-queue?reason=teacher_submitted&limit=100');
    const item = queue.body.payload.items.find((i: { id: string }) => i.id === q.id);
    expect(item).toMatchObject({ reasons: ['teacher_submitted'] });
  });

  it('reject needs a reason; teachers cannot reject', async () => {
    const q = await author(agents.teacher);
    expect((await review(agents.teacher, q.id, 'reject', 'Ambiguous')).status).toBe(403);
    expect((await review(agents.admin, q.id, 'reject')).status).toBe(400);
    expect((await review(agents.admin, q.id, 'reject', 'Ambiguous')).body.payload.status).toBe('rejected');
  });

  it('admin_verify a published question', async () => {
    const q = await author(agents.teacher);
    await review(agents.admin, q.id, 'approve').expect(200);
    expect((await review(agents.teacher, q.id, 'admin_verify')).status).toBe(403);
    expect((await review(agents.admin, q.id, 'admin_verify')).body.payload.adminVerified).toBe(true);
  });

  it('bulk approve: auto_verified only, others skipped with a reason', async () => {
    const a = await author(agents.teacher);
    const b = await author(agents.teacher);
    await setStatus(a.id, 'auto_verified');
    const res = await agents.admin.post('/api/v1/questions/review/bulk').send({ ids: [a.id, b.id] });
    expect(res.status).toBe(200);
    expect(res.body.payload.approved).toEqual([a.id]);
    expect(res.body.payload.skipped).toEqual([{ id: b.id, reason: 'status is needs_review' }]);
  });
});

describe('edit and versions (US-3.4)', () => {
  it('unpublished edit is in place and goes back through verification', async () => {
    const q = await author(agents.teacher);
    await review(agents.admin, q.id, 'reject', 'typo').expect(200);
    const res = await agents.teacher
      .patch(`/api/v1/questions/${q.id}`)
      .send({ stem: 'A pole casts a shadow equal to its height. What is the angle of elevation $\\theta$?' });
    expect(res.status).toBe(200);
    expect(res.body.payload).toMatchObject({ id: q.id, status: 'needs_review', version: 1 });
  });

  it("teachers cannot edit others' drafts or published questions", async () => {
    const q = await author(agents.teacher);
    expect((await agents.teacher2.patch(`/api/v1/questions/${q.id}`).send({ tags: ['x'] })).status).toBe(404);
    await review(agents.admin, q.id, 'approve').expect(200);
    expect((await agents.teacher.patch(`/api/v1/questions/${q.id}`).send({ difficulty: 3 })).status).toBe(
      403,
    );
  });

  it('editing a published question creates v2 and supersedes v1', async () => {
    const v1 = await author(agents.teacher);
    await review(agents.admin, v1.id, 'approve').expect(200);
    const res = await agents.admin.patch(`/api/v1/questions/${v1.id}`).send({ difficulty: 3 });
    expect(res.status).toBe(200);
    const v2 = res.body.payload;
    expect(v2).toMatchObject({
      version: 2,
      status: 'published',
      previousVersionId: v1.id,
      rootQuestionId: v1.id,
      difficulty: 3,
    });
    expect(v2.id).not.toBe(v1.id);
    expect(v2.versions.map((v: { version: number; status: string }) => [v.version, v.status])).toEqual([
      [1, 'retired'],
      [2, 'published'],
    ]);
    const old = await agents.admin.get(`/api/v1/questions/${v1.id}`);
    expect(old.body.payload).toMatchObject({ status: 'retired', retiredReason: 'superseded' });
    // an old version cannot be restored
    expect((await review(agents.admin, v1.id, 'restore')).status).toBe(409);
    // tags on a published question are edited in place
    const tagged = await agents.admin.patch(`/api/v1/questions/${v2.id}`).send({ tags: ['revised'] });
    expect(tagged.body.payload).toMatchObject({ id: v2.id, version: 2, tags: ['revised'] });
  });
});

describe('similar questions in the detail (spec §7.3, BE-plan S2)', () => {
  // Verification runs inline in tests (AI_VERIFY_INLINE), which also stores each question's
  // embedding, so these two near-identical questions are each other's closest match.
  it("shows up to 3 similar questions; teachers never see another teacher's draft", async () => {
    const a = await author(agents.teacher, {
      stem: 'Similar probe: a ladder leans on a wall at $60^\\circ$. Find the height it reaches on the wall.',
    });
    const b = await author(agents.teacher2, {
      stem: 'Similar probe: a ladder leans on a wall at $60^\\circ$. Find the height that it reaches on the wall.',
    });
    const ids = (res: request.Response) => res.body.payload.similar.map((s: { id: string }) => s.id);

    const asAdmin = await agents.admin.get(`/api/v1/questions/${a.id}`);
    expect(asAdmin.status).toBe(200);
    expect(asAdmin.body.payload.similar.length).toBeLessThanOrEqual(3);
    expect(ids(asAdmin)).toContain(b.id); // admins see every draft in scope
    expect(ids(asAdmin)).not.toContain(a.id); // never itself

    const asTeacher = await agents.teacher.get(`/api/v1/questions/${a.id}`);
    expect(ids(asTeacher)).not.toContain(b.id); // teacher2's draft stays hidden
    for (const s of asTeacher.body.payload.similar) {
      expect(s.status === 'published' || s.createdBy === userIds.teacher).toBe(true);
    }
  });
});

describe('reports and the review queue (US-3.5, spec §7.4)', () => {
  let published: string;

  beforeAll(async () => {
    published = (await author(agents.teacher)).id;
    await review(agents.admin, published, 'approve').expect(200);
  });

  it('students report published questions only; one open report per user', async () => {
    const res = await agents.student
      .post(`/api/v1/questions/${published}/reports`)
      .send({ reason: 'unclear', details: 'Hmm' });
    expect(res.status).toBe(201);
    expect(
      (await agents.student.post(`/api/v1/questions/${published}/reports`).send({ reason: 'typo' })).status,
    ).toBe(409);
    const draft = await author(agents.teacher);
    expect(
      (await agents.student.post(`/api/v1/questions/${draft.id}/reports`).send({ reason: 'typo' })).status,
    ).toBe(404);
  });

  it('a teacher wrong_answer report puts it in the queue as reported', async () => {
    await agents.teacher2
      .post(`/api/v1/questions/${published}/reports`)
      .send({ reason: 'wrong_answer' })
      .expect(201);
    const queue = await agents.admin.get('/api/v1/review-queue?reason=reported&limit=100');
    const item = queue.body.payload.items.find((i: { id: string }) => i.id === published);
    expect(item).toMatchObject({ reasons: ['reported'], openReportCount: 2 });
    expect((await agents.teacher.get('/api/v1/review-queue')).status).toBe(403);
  });

  it('needs_review items are in the queue', async () => {
    const q = await author(agents.teacher);
    const queue = await agents.admin.get('/api/v1/review-queue?reason=needs_review&limit=100');
    expect(queue.body.payload.items.map((i: { id: string }) => i.id)).toContain(q.id);
  });

  it('hasOpenReports filter and resolving a report', async () => {
    const list = await agents.admin.get('/api/v1/questions?hasOpenReports=true&limit=100');
    expect(list.body.payload.items.map((i: { id: string }) => i.id)).toEqual([published]);

    const report = await QuestionReport.findOne({ where: { questionId: published, reason: 'unclear' } });
    const res = await agents.admin
      .patch(`/api/v1/questions/reports/${report!.id}`)
      .send({ status: 'dismissed' });
    expect(res.body.payload).toMatchObject({ status: 'dismissed', resolvedBy: userIds.admin });
    expect(
      (await agents.admin.patch(`/api/v1/questions/reports/${report!.id}`).send({ status: 'resolved' }))
        .status,
    ).toBe(409);
  });

  it('retiring resolves open reports; restore republishes', async () => {
    await review(agents.admin, published, 'retire', 'Wrong key').expect(200);
    expect(await QuestionReport.count({ where: { questionId: published, status: 'open' } })).toBe(0);
    expect((await review(agents.admin, published, 'restore')).body.payload.status).toBe('published');
  });
});

describe('question history (question_events)', () => {
  type Ev = {
    event: string;
    questionId: string;
    version: number | null;
    actorId: string | null;
    actorName: string | null;
    actorKind: string;
    fromStatus: string | null;
    toStatus: string | null;
    comment: string | null;
    meta: Record<string, unknown> | null;
  };
  const historyOf = async (agent: Agent, id: string) => {
    const res = await agent.get(`/api/v1/questions/${id}/history`);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    return res.body.payload.items as Ev[];
  };

  it('records the whole lifecycle across versions, with edit diffs and actors', async () => {
    const q = await author(agents.teacher);
    // in-place edit of an unpublished question (one option changed)
    const current = await agents.admin.get(`/api/v1/questions/${q.id}`);
    const options = current.body.payload.options.map(
      (o: { content: string; isCorrect: boolean; rationale: string | null }, i: number) => ({
        content: i === 1 ? `${o.content} (edited)` : o.content,
        isCorrect: o.isCorrect,
        rationale: o.rationale,
      }),
    );
    await agents.teacher.patch(`/api/v1/questions/${q.id}`).send({ options }).expect(200);
    await setStatus(q.id, 'needs_review');
    await review(agents.admin, q.id, 'approve', 'Looks right').expect(200);
    const v2 = (await agents.admin.patch(`/api/v1/questions/${q.id}`).send({ difficulty: 3 }).expect(200))
      .body.payload as { id: string };
    await agents.student
      .post(`/api/v1/questions/${v2.id}/reports`)
      .send({ reason: 'typo', details: 'spelling' })
      .expect(201);
    const report = await QuestionReport.findOne({ where: { questionId: v2.id } });
    await agents.admin
      .patch(`/api/v1/questions/reports/${report!.id}`)
      .send({ status: 'resolved', comment: 'fixed' })
      .expect(200);
    expect((await QuestionReport.findByPk(report!.id))!.resolvedAt).toBeInstanceOf(Date);

    const items = await historyOf(agents.admin, v2.id);
    const userEvents = items.filter((e) => e.actorKind === 'user').map((e) => e.event);
    expect(userEvents).toEqual([
      'created',
      'edited',
      'approved',
      'new_version',
      'reported',
      'report_resolved',
    ]);

    const editEv = items.find((e) => e.event === 'edited')!;
    expect(editEv).toMatchObject({ actorId: userIds.teacher, questionId: q.id, version: 1 });
    expect((editEv.meta!.changes as { field: string }[]).map((c) => c.field)).toEqual(['option.1']);

    const approveEv = items.find((e) => e.event === 'approved')!;
    expect(approveEv).toMatchObject({
      fromStatus: 'needs_review',
      toStatus: 'published',
      comment: 'Looks right',
    });
    expect(approveEv.actorName).toBeTruthy();

    const nv = items.find((e) => e.event === 'new_version')!;
    expect(nv).toMatchObject({ questionId: v2.id, version: 2 });
    expect(nv.meta).toMatchObject({ fromVersion: 1, toVersion: 2, previousQuestionId: q.id });
    expect(nv.meta!.changes).toEqual([{ field: 'difficulty', before: 2, after: 3 }]);

    expect(items.find((e) => e.event === 'report_resolved')).toMatchObject({
      questionId: v2.id,
      comment: 'fixed',
    });
    // the same timeline from either version
    expect((await historyOf(agents.admin, q.id)).length).toBe(items.length);
    // teachers do not see who reported
    const asTeacher = await historyOf(agents.teacher, v2.id);
    expect(asTeacher.find((e) => e.event === 'reported')).toMatchObject({ actorId: null, actorName: null });
  });

  it('the queue shows when a question entered it and its latest event', async () => {
    const q = await author(agents.teacher);
    const queue = await agents.admin.get('/api/v1/review-queue?reason=needs_review&limit=100');
    const item = queue.body.payload.items.find((i: { id: string }) => i.id === q.id);
    expect(item).toBeTruthy();
    expect(Date.parse(item.enteredQueueAt)).toBeGreaterThanOrEqual(Date.parse(item.createdAt));
    expect(item.lastEvent).toMatchObject({ actorKind: expect.any(String), createdAt: expect.any(String) });
    const times = queue.body.payload.items.map((i: { enteredQueueAt: string }) =>
      Date.parse(i.enteredQueueAt),
    );
    expect([...times].sort((a, b) => b - a)).toEqual(times);
  });
});

describe('search, filters, bucket health', () => {
  it('q search returns highlights; taxonomy filter covers descendants; cursor pages', async () => {
    const res = await agents.admin.get(`/api/v1/questions?q=shadow&taxonomyNodeId=${subjectId}&limit=2`);
    expect(res.status).toBe(200);
    const first = res.body.payload.items[0];
    expect(first.stem.slice(first.stemHighlights[0].start, first.stemHighlights[0].end).toLowerCase()).toBe(
      'shadow',
    );
    expect(res.body.payload.nextCursor).toBeTruthy();
    const next = await agents.admin.get(
      `/api/v1/questions?q=shadow&taxonomyNodeId=${subjectId}&limit=2&cursor=${res.body.payload.nextCursor}`,
    );
    const ids = [...res.body.payload.items, ...next.body.payload.items].map((i: { id: string }) => i.id);
    expect(new Set(ids).size).toBe(ids.length);
  });

  it('createdBy=me and status filters combine', async () => {
    const res = await agents.teacher.get('/api/v1/questions?createdBy=me&status=rejected&limit=100');
    expect(res.body.payload.items.length).toBeGreaterThan(0);
    for (const i of res.body.payload.items)
      expect(i).toMatchObject({ createdBy: userIds.teacher, status: 'rejected' });
  });

  it('bucket health counts per language × difficulty × status', async () => {
    const res = await agents.teacher.get(`/api/v1/buckets/${subtopicId}/health`);
    expect(res.status).toBe(200);
    const cell = res.body.payload.cells.find(
      (c: { language: string; difficulty: number }) => c.language === 'en' && c.difficulty === 2,
    );
    const dbPublished = await Question.count({
      where: { subtopicId, language: 'en', difficulty: 2, status: 'published', ownerTenantId: null },
    });
    expect(cell.published).toBe(dbPublished);
    expect(res.body.payload.cells).toHaveLength(6); // en, hi × 3 difficulties
  });
});

describe('exported service for the AI dev', () => {
  it('insertGeneratedBatch skips duplicates (in the bank and inside the batch)', async () => {
    const existing = body();
    await agents.teacher.post('/api/v1/questions').send(existing).expect(201);
    const fresh = body();
    const ctx = { tenantId: platformId, userId: userIds.admin!, role: 'content_admin' as const };
    const item = (b: ReturnType<typeof body>) => ({
      subtopicId,
      language: 'en' as const,
      difficulty: 2,
      stem: b.stem,
      explanation: b.explanation,
      options: b.options,
      aiModel: 'fake',
    });
    const res = await insertGeneratedBatch(ctx, '00000000-0000-7000-8000-000000000001', [
      item(existing),
      item(fresh),
      item(fresh),
    ]);
    expect(res.inserted.map((i) => i.index)).toEqual([1]);
    expect(res.skippedDuplicates.map((s) => s.index)).toEqual([0, 2]);
    const q = await Question.findByPk(res.inserted[0]!.id);
    expect(q).toMatchObject({ source: 'ai', status: 'generated', ownerTenantId: null, aiModel: 'fake' });
  });

  it('every change is audited', async () => {
    const actions = new Set(
      (await AuditLog.findAll({ where: { entityType: 'question' } })).map((a) => a.action),
    );
    for (const a of [
      'question.create',
      'question.approve',
      'question.reject',
      'question.retire',
      'question.restore',
      'question.new_version',
      'question.update',
      'question.verification',
      'question.report',
    ]) {
      expect(actions).toContain(a);
    }
  });
});
