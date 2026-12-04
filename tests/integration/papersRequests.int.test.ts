/**
 * Admin "exact" generation jobs, question papers and teachers' question requests against real
 * Postgres + pgvector + Redis, with the fake AI provider.
 * WARNING: truncates every table in the configured database (DB_NAME must end with _test).
 *
 * What it proves:
 * - exact jobs (kind 'exact', admins only): generate exactly `count` NEW questions whatever the bank
 *   holds; AI-verified items are published at once (verifiedVia 'ai' + verifiedModel), the rest wait
 *   in needs_review; untilVerified keeps going until `count` are published (safety stop at 3×count);
 * - papers: built from the published bank only, rows report shortBy, ready is refused while short,
 *   private to the author (admins see all), replace / fill;
 * - requests: teacher asks → admins emailed; one open request per bucket; admin rejects or fulfils
 *   with an exact job (request → generating → fulfilled when the job ends).
 *
 * How to run: `npx vitest run --project integration tests/integration/papersRequests.int.test.ts`.
 * Tests in a describe share data and run in order. No BullMQ worker runs: jobs are run by calling
 * runGenerationJob directly, as in pipeline.int.test.ts.
 */
import bcrypt from 'bcryptjs';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { env } from '../../src/config/env';
import { closeRedis, connectRedis, redis } from '../../src/config/redis';
import { closeQueues, getQueue, QUEUE_NAMES } from '../../src/config/queue.config';
import { sequelize } from '../../src/config/db.config';
import { createApp } from '../../src/app';
import { closeDb, initDb, models } from '../../src/db';
import { FakeGenerator } from '../../src/ai/fake';
import { toBankItem } from '../../src/modules/generation/mapper';
import {
  runGenerationJob,
  UNTIL_VERIFIED_SAVE_FACTOR,
} from '../../src/modules/generation/processors/generate';
import { invalidatePoolCache } from '../../src/modules/generation/service';
import { resetPlatformTenantCache } from '../../src/modules/identity/repo';
import * as questionbank from '../../src/modules/questionbank/service';

const { Tenant, User, TaxonomyNode, Question, GenerationJob } = models;
const app = createApp();
const PASSWORD = 'Passw0rd!123';
type Agent = ReturnType<typeof request.agent>;
type Who = 'superAdmin' | 'admin' | 'teacher' | 'teacher2' | 'student';
const agents = {} as Record<Who, Agent>;
const users = {} as Record<Who, { id: string; tenantId: string }>;
/** Subtopics b0…b9: one bucket per test where possible. */
const subs: string[] = [];
let platformId: string;

/** runGenerationJob options: fake provider, retries never sleep. */
const fakeRun = { provider: 'fake' as const, retry: { sleep: async () => {} } };
/** Bucket i = subtopic b<i>, English, difficulty 2. */
const bucket = (i: number) => ({ subtopicId: subs[i]!, language: 'en' as const, difficulty: 2 as const });
/** Body for /generation/plan and /generation/jobs. */
const want = (i: number, count: number, extra: Record<string, unknown> = {}) => ({
  ...bucket(i),
  count,
  ...extra,
});
/** Body for an exact job. */
const exact = (i: number, count: number, extra: Record<string, unknown> = {}) =>
  want(i, count, { kind: 'exact', ...extra });

/** Put `n` published fake questions into bucket i (shared bank). Different `seed` = different questions. */
const seedPublished = async (i: number, n: number, seed = 99) => {
  const g = new FakeGenerator({ seed });
  const items = [];
  for (let left = n; left > 0; left -= 10) {
    const r = await g.generate({
      subject: 's',
      chapter: 'c',
      topic: 't',
      subtopic: 'x',
      grades: [9],
      language: 'en',
      difficulty: 2,
      count: Math.min(10, left),
      avoidStems: [],
    });
    items.push(...r.items);
  }
  const res = await questionbank.insertGeneratedBatch(
    { tenantId: platformId, userId: users.admin.id, role: 'content_admin' },
    '00000000-0000-7000-8000-0000000000ff',
    items.map((q) => toBankItem(q, bucket(i), 'seed')),
  );
  expect(res.inserted).toHaveLength(n);
  await Question.update({ status: 'published' } as never, { where: { id: res.inserted.map((r) => r.id) } });
  await invalidatePoolCache(bucket(i));
  return res.inserted.map((r) => r.id);
};

/** Templates of the email jobs queued so far (no worker runs, so they stay in the queue). */
const queuedEmails = async () =>
  (await getQueue(QUEUE_NAMES.email).getJobs(['waiting', 'delayed', 'prioritized'])).map(
    (j) => j.data as { template: string; to: string },
  );

beforeAll(async () => {
  if (!env.DB_NAME.endsWith('_test'))
    throw new Error(`Refusing to run: DB_NAME=${env.DB_NAME} must end with _test`);
  await connectRedis();
  await redis.flushdb();
  await initDb({ sync: true });
  await sequelize.query(
    `TRUNCATE question_paper_items, question_paper_rows, question_papers, question_requests,
              ai_usage_ledger, generation_jobs, app_settings, audit_log, question_reports, question_reviews,
              question_options, questions, taxonomy_nodes, users, tenants RESTART IDENTITY CASCADE`,
  );
  resetPlatformTenantCache();
  const platform = await Tenant.create({ name: 'Prepjini', slug: 'prepjini', isPlatform: true });
  platformId = platform.id;
  const list: [Who, string][] = [
    ['superAdmin', 'super_admin'],
    ['admin', 'content_admin'],
    ['teacher', 'teacher'],
    ['teacher2', 'teacher'],
    ['student', 'student'],
  ];
  for (const [who, role] of list) {
    const u = await User.create({
      tenantId: platformId,
      email: `${who.toLowerCase()}@papers.test`,
      fullName: who,
      role: role as never,
      passwordHash: await bcrypt.hash(PASSWORD, 4),
    });
    users[who] = { id: u.id, tenantId: platformId };
    const agent = request.agent(app);
    await agent
      .post('/api/v1/auth/login')
      .send({ email: `${who.toLowerCase()}@papers.test`, password: PASSWORD })
      .expect(200);
    agents[who] = agent;
  }
  const mk = (parentId: string | null, level: string, name: string, path: string) =>
    TaxonomyNode.create({
      parentId,
      level,
      name,
      slug: name,
      path,
      grades: [9, 10],
      languages: ['en', 'hi'],
    } as never);
  const s = await mk(null, 'subject', 'maths', 'maths');
  const c = await mk(s.id, 'chapter', 'arith', 'maths.arith');
  const t = await mk(c.id, 'topic', 'add', 'maths.arith.add');
  for (let i = 0; i < 10; i++) subs.push((await mk(t.id, 'subtopic', `b${i}`, `maths.arith.add.b${i}`)).id);
});

// fresh Redis per test: rate limits, bucket locks, pool caches and queued jobs
beforeEach(async () => {
  await redis.flushdb();
});

afterAll(async () => {
  await closeQueues();
  await closeRedis();
  await closeDb();
});

describe('exact generation jobs (admins only)', () => {
  it('teachers and students get 403 on /generation/jobs and /generation/plan', async () => {
    await agents.teacher.post('/api/v1/generation/jobs').send(exact(0, 5)).expect(403);
    await agents.teacher.post('/api/v1/generation/jobs').send(want(0, 5)).expect(403);
    await agents.teacher.post('/api/v1/generation/plan').send(exact(0, 5)).expect(403);
    await agents.student.post('/api/v1/generation/jobs').send(exact(0, 5)).expect(403);
    expect(await GenerationJob.count({ where: { subtopicId: subs[0] } })).toBe(0);
  });

  // The bank already has 20 published questions; an on_demand request for 5 would use the bank,
  // but an exact request ignores the bank and generates exactly 5 new ones. While that job is
  // active, a second exact request for the bucket is refused (409 + the running job's id) instead
  // of silently attaching to a job with a different size.
  it('ignores the bank: target === count even when the bucket is full; a second exact → 409', async () => {
    await seedPublished(0, 20);
    const onDemand = await agents.admin.post('/api/v1/generation/plan').send(want(0, 5)).expect(200);
    expect(onDemand.body.payload.action).toBe('use_bank');

    const plan = await agents.admin.post('/api/v1/generation/plan').send(exact(0, 5)).expect(200);
    expect(plan.body.payload).toMatchObject({ action: 'generating', target: 5, needed: 5, dryRun: true });

    const res = await agents.admin.post('/api/v1/generation/jobs').send(exact(0, 5)).expect(201);
    expect(res.body.payload).toMatchObject({ action: 'generating', target: 5 });
    const jobId = res.body.payload.jobId as string;
    const job = (await GenerationJob.findByPk(jobId))!;
    expect(job).toMatchObject({ kind: 'exact', targetCount: 5, untilVerified: false, requestId: null });

    const again = await agents.superAdmin.post('/api/v1/generation/jobs').send(exact(0, 3)).expect(409);
    expect(again.body.details).toEqual({ jobId });
    // untilVerified / requestId only make sense for exact jobs
    await agents.admin
      .post('/api/v1/generation/plan')
      .send(want(0, 5, { untilVerified: true }))
      .expect(400);

    await agents.admin.post(`/api/v1/generation/jobs/${jobId}/cancel`).expect(200);
  });

  // untilVerified=false: stop once 6 are saved. The fake puts a wrong key on every 3rd item, so
  // the verifier disagrees on items 3 and 6: 4 published straight away, 2 left for review.
  it('untilVerified=false: exactly N saved; AI-verified ones published with verifiedVia ai', async () => {
    const res = await agents.admin.post('/api/v1/generation/jobs').send(exact(1, 6)).expect(201);
    const jobId = res.body.payload.jobId as string;
    expect(await runGenerationJob(jobId, { ...fakeRun, fake: { wrongKeyEvery: 3 } })).toBe('completed');

    const job = (await GenerationJob.findByPk(jobId))!;
    expect(job.acceptedCount).toBe(6);
    expect(job.publishedCount + job.flaggedCount).toBe(6);
    expect(job.publishedCount).toBe(4);
    expect(job.flaggedCount).toBe(2);

    const qs = await Question.findAll({ where: { generationJobId: jobId } });
    expect(qs).toHaveLength(6);
    const published = qs.filter((q) => q.status === 'published');
    expect(published).toHaveLength(4);
    for (const q of published) {
      expect(q.verifiedVia).toBe('ai');
      expect(q.verifiedModel).toBeTruthy();
      expect(q.approvedBy).toBeNull();
    }
    expect(qs.filter((q) => q.status === 'needs_review')).toHaveLength(2);

    const dto = await agents.admin.get(`/api/v1/generation/jobs/${jobId}`).expect(200);
    expect(dto.body.payload).toMatchObject({
      kind: 'exact',
      status: 'completed',
      acceptedCount: 6,
      publishedCount: 4,
      flaggedCount: 2,
      untilVerified: false,
      requestId: null,
    });
    // the bank's summaries show the AI label
    const list = await agents.admin.get(
      `/api/v1/questions?taxonomyNodeId=${subs[1]}&status=published&limit=100`,
    );
    expect(list.status).toBe(200);
    for (const item of list.body.payload.items) {
      expect(item).toMatchObject({ verifiedVia: 'ai', approvedBy: null });
      expect(item.verifiedModel).toBeTruthy();
    }
  });

  // untilVerified=true: keep generating until 6 are PUBLISHED; flagged ones still go to review.
  it('untilVerified=true: keeps going until N are published', async () => {
    const res = await agents.admin
      .post('/api/v1/generation/jobs')
      .send(exact(2, 6, { untilVerified: true }))
      .expect(201);
    const jobId = res.body.payload.jobId as string;
    expect(await runGenerationJob(jobId, { ...fakeRun, fake: { wrongKeyEvery: 3 } })).toBe('completed');
    const job = (await GenerationJob.findByPk(jobId))!;
    expect(job.untilVerified).toBe(true);
    expect(job.publishedCount).toBe(6);
    expect(job.flaggedCount).toBeGreaterThan(0);
    expect(job.acceptedCount).toBe(job.publishedCount + job.flaggedCount);
    expect(
      await Question.count({
        where: { generationJobId: jobId, status: 'published', verifiedVia: 'ai' } as never,
      }),
    ).toBe(6);
  });

  // A bucket the verifier always rejects must not burn the budget: stop at 3 × N saved.
  it('untilVerified=true: safety stop after 3×N saved when nothing passes', async () => {
    const res = await agents.admin
      .post('/api/v1/generation/jobs')
      .send(exact(3, 2, { untilVerified: true }))
      .expect(201);
    const jobId = res.body.payload.jobId as string;
    expect(await runGenerationJob(jobId, { ...fakeRun, fake: { wrongKeyEvery: 1 } })).toBe(
      'partially_completed',
    );
    const job = (await GenerationJob.findByPk(jobId))!;
    expect(job.publishedCount).toBe(0);
    expect(job.acceptedCount).toBe(2 * UNTIL_VERIFIED_SAVE_FACTOR);
  });
});

describe('question papers (published bank only)', () => {
  let paperId: string;
  let shortRowId: string;

  // Row 1: bucket 4 holds 3 published questions, the paper wants 5 → shortBy 2.
  // Row 2: bucket 5 holds 4 published, the paper wants 2 → complete, and spares for "replace".
  it('teacher creates a paper; a row the bank cannot fill reports shortBy > 0', async () => {
    await seedPublished(4, 3, 41);
    await seedPublished(5, 4, 51);
    const res = await agents.teacher
      .post('/api/v1/papers')
      .send({
        title: 'Unit test 1',
        durationMin: 30,
        rows: [
          { ...bucket(4), count: 5 },
          { ...bucket(5), count: 2 },
        ],
      })
      .expect(201);
    const p = res.body.payload;
    paperId = p.id;
    expect(p).toMatchObject({ status: 'draft', createdBy: users.teacher.id, questionCount: 7, shortBy: 2 });
    expect(p.rows).toHaveLength(2);
    expect(p.rows[0]).toMatchObject({ count: 5, have: 3, shortBy: 2, openRequestId: null });
    expect(p.rows[1]).toMatchObject({ count: 2, have: 2, shortBy: 0 });
    shortRowId = p.rows[0].id;
    const ids = p.rows.flatMap((r: { items: { question: { id: string } }[] }) =>
      r.items.map((i) => i.question.id),
    );
    expect(new Set(ids).size).toBe(5);
  });

  it('ready is refused while a row is short (409 with the short rows)', async () => {
    const res = await agents.teacher.post(`/api/v1/papers/${paperId}/ready`).expect(409);
    expect(res.body.details).toEqual({ rows: [{ rowId: shortRowId, shortBy: 2 }] });
  });

  it('papers are private: another teacher gets 404; admins can read; lists are per user', async () => {
    await agents.teacher2.get(`/api/v1/papers/${paperId}`).expect(404);
    await agents.teacher2.post(`/api/v1/papers/${paperId}/fill`).expect(404);
    const asAdmin = await agents.admin.get(`/api/v1/papers/${paperId}`).expect(200);
    expect(asAdmin.body.payload.id).toBe(paperId);
    const mine = await agents.teacher.get('/api/v1/papers').expect(200);
    expect(mine.body.payload.items.map((i: { id: string }) => i.id)).toContain(paperId);
    const other = await agents.teacher2.get('/api/v1/papers').expect(200);
    expect(other.body.payload.items.map((i: { id: string }) => i.id)).not.toContain(paperId);
    await agents.student.get('/api/v1/papers').expect(403);
  });

  it('replace swaps an item for another published question of the same row', async () => {
    const before = (await agents.teacher.get(`/api/v1/papers/${paperId}`)).body.payload;
    const row = before.rows[1];
    const item = row.items[0];
    const res = await agents.teacher
      .post(`/api/v1/papers/${paperId}/items/${item.itemId}/replace`)
      .expect(200);
    const after = res.body.payload.rows[1];
    const swapped = after.items.find((i: { itemId: string }) => i.itemId === item.itemId);
    expect(swapped.question.id).not.toBe(item.question.id);
    expect(swapped.question).toMatchObject({ subtopicId: subs[5], status: 'published' });
    expect(after.items.map((i: { question: { id: string } }) => i.question.id)).not.toContain(
      item.question.id,
    );
    // the short row has no spare question to swap in
    const shortItem = before.rows[0].items[0];
    await agents.teacher.post(`/api/v1/papers/${paperId}/items/${shortItem.itemId}/replace`).expect(409);
  });

  it('PATCH edits details; matching rows keep their questions', async () => {
    const before = (await agents.teacher.get(`/api/v1/papers/${paperId}`)).body.payload;
    const res = await agents.teacher
      .patch(`/api/v1/papers/${paperId}`)
      .send({
        title: 'Unit test 1 (v2)',
        rows: before.rows.map((r: { count: number }, i: number) => ({
          ...bucket(i === 0 ? 4 : 5),
          count: r.count,
        })),
      })
      .expect(200);
    expect(res.body.payload).toMatchObject({ title: 'Unit test 1 (v2)', status: 'draft', shortBy: 2 });
    const ids = (p: { rows: { items: { question: { id: string } }[] }[] }) =>
      p.rows[1]!.items.map((i) => i.question.id).sort();
    expect(ids(res.body.payload)).toEqual(ids(before));
    await agents.teacher2.patch(`/api/v1/papers/${paperId}`).send({ title: 'x' }).expect(404);
  });

  it('after more questions are published, fill tops the row up and ready succeeds', async () => {
    await seedPublished(4, 5, 42);
    const filled = await agents.teacher.post(`/api/v1/papers/${paperId}/fill`).expect(200);
    expect(filled.body.payload.shortBy).toBe(0);
    expect(filled.body.payload.rows[0]).toMatchObject({ have: 5, shortBy: 0 });
    const ready = await agents.teacher.post(`/api/v1/papers/${paperId}/ready`).expect(200);
    expect(ready.body.payload.status).toBe('ready');
  });
});

describe('question requests (teacher → admin)', () => {
  let requestId: string;

  it('teacher creates a request (admins emailed); a duplicate open request → 409', async () => {
    const res = await agents.teacher
      .post('/api/v1/question-requests')
      .send({ ...bucket(6), count: 4, note: 'Need more for my test' })
      .expect(201);
    requestId = res.body.payload.id;
    expect(res.body.payload).toMatchObject({
      status: 'pending',
      requestedBy: users.teacher.id,
      requestedByName: 'teacher',
      count: 4,
      note: 'Need more for my test',
      generationJobId: null,
    });
    const emails = await queuedEmails();
    expect(
      emails
        .filter((e) => e.template === 'question_request_new')
        .map((e) => e.to)
        .sort(),
    ).toEqual(['admin@papers.test', 'superadmin@papers.test']);

    const dup = await agents.teacher
      .post('/api/v1/question-requests')
      .send({ ...bucket(6), count: 2 })
      .expect(409);
    expect(dup.body.details).toEqual({ requestId });
    // admins cannot raise requests; students cannot see them
    await agents.admin
      .post('/api/v1/question-requests')
      .send({ ...bucket(6), count: 2 })
      .expect(403);
    await agents.student.get('/api/v1/question-requests').expect(403);
  });

  it('admins list every request; teachers only their own', async () => {
    const all = await agents.admin.get('/api/v1/question-requests').expect(200);
    expect(all.body.payload.items.map((i: { id: string }) => i.id)).toContain(requestId);
    const other = await agents.teacher2.get('/api/v1/question-requests').expect(200);
    expect(other.body.payload.items.map((i: { id: string }) => i.id)).not.toContain(requestId);
    await agents.teacher2.get(`/api/v1/question-requests/${requestId}`).expect(404);
    await agents.teacher.get(`/api/v1/question-requests/${requestId}`).expect(200);
  });

  it('teacher cannot reject; admin rejects with a note (teacher emailed); only pending can be rejected', async () => {
    await agents.teacher
      .post(`/api/v1/question-requests/${requestId}/reject`)
      .send({ note: 'no' })
      .expect(403);
    await agents.admin.post(`/api/v1/question-requests/${requestId}/reject`).send({}).expect(400);
    const res = await agents.admin
      .post(`/api/v1/question-requests/${requestId}/reject`)
      .send({ note: 'The bank already covers this' })
      .expect(200);
    expect(res.body.payload).toMatchObject({
      status: 'rejected',
      adminNote: 'The bank already covers this',
      handledBy: users.admin.id,
    });
    expect((await queuedEmails()).map((e) => e.template)).toContain('question_request_rejected');
    await agents.admin
      .post(`/api/v1/question-requests/${requestId}/reject`)
      .send({ note: 'again' })
      .expect(409);
  });

  // A rejected request is closed, so the teacher may ask again. The admin fulfils it with an
  // exact job linked by requestId: pending → generating → fulfilled when the job completes.
  it('fulfilled via an exact job with requestId', async () => {
    const created = await agents.teacher
      .post('/api/v1/question-requests')
      .send({ ...bucket(6), count: 3 })
      .expect(201);
    const id = created.body.payload.id as string;
    // requestId only with kind exact
    await agents.admin
      .post('/api/v1/generation/jobs')
      .send(want(6, 3, { requestId: id }))
      .expect(400);

    const job = await agents.admin
      .post('/api/v1/generation/jobs')
      .send(exact(6, 3, { requestId: id }))
      .expect(201);
    const jobId = job.body.payload.jobId as string;
    const generating = await agents.teacher.get(`/api/v1/question-requests/${id}`).expect(200);
    expect(generating.body.payload).toMatchObject({
      status: 'generating',
      generationJobId: jobId,
      handledBy: users.admin.id,
    });
    expect((await GenerationJob.findByPk(jobId))!.requestId).toBe(id);
    // the request is no longer pending: it cannot be fulfilled twice
    await agents.superAdmin
      .post('/api/v1/generation/jobs')
      .send(exact(7, 3, { requestId: id }))
      .expect(409);

    expect(await runGenerationJob(jobId, fakeRun)).toBe('completed');
    const done = await agents.teacher.get(`/api/v1/question-requests/${id}`).expect(200);
    expect(done.body.payload.status).toBe('fulfilled');
    expect(done.body.payload.adminNote).toContain('3 question(s) published');
    expect((await queuedEmails()).map((e) => e.template)).toContain('question_request_done');
    // fulfilled is closed: the teacher may open a new request for the bucket
    await agents.teacher
      .post('/api/v1/question-requests')
      .send({ ...bucket(6), count: 1 })
      .expect(201);
  });

  it('cancelling the job puts the request back to pending', async () => {
    const created = await agents.teacher2
      .post('/api/v1/question-requests')
      .send({ ...bucket(8), count: 2 })
      .expect(201);
    const id = created.body.payload.id as string;
    const job = await agents.admin
      .post('/api/v1/generation/jobs')
      .send(exact(8, 2, { requestId: id }))
      .expect(201);
    await agents.admin.post(`/api/v1/generation/jobs/${job.body.payload.jobId}/cancel`).expect(200);
    const back = await agents.teacher2.get(`/api/v1/question-requests/${id}`).expect(200);
    expect(back.body.payload.status).toBe('pending');
  });
});
