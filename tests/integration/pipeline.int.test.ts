/**
 * AI step 2 (pipeline) against real Postgres + pgvector + Redis, with the fake provider:
 * planner (use_bank / attach / generating), 20 parallel requests → 1 job, budgets and quotas,
 * the generate processor (checks, dedupe, verification, ledger), cancel, pause, resume,
 * authored-question verification, similar questions, SSE, admin usage + settings.
 * WARNING: truncates every table in the configured database (DB_NAME must end with _test).
 */
import bcrypt from 'bcryptjs';
import request from 'supertest';
import { Op } from 'sequelize';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { env } from '../../src/config/env';
import { closeRedis, connectRedis, redis } from '../../src/config/redis';
import { closeQueues } from '../../src/config/queue.config';
import { sequelize } from '../../src/config/db.config';
import { createApp } from '../../src/app';
import { closeDb, initDb, models } from '../../src/db';
import { embeddingText } from '../../src/ai';
import { FakeGenerator } from '../../src/ai/fake';
import { publishProgress } from '../../src/modules/generation/events';
import { toBankItem } from '../../src/modules/generation/mapper';
import { runGenerationJob } from '../../src/modules/generation/processors/generate';
import { invalidatePoolCache, lockKey, poolCount, toJobDto } from '../../src/modules/generation/service';
import { resetPlatformTenantCache } from '../../src/modules/identity/repo';
import * as questionbank from '../../src/modules/questionbank/service';

const { Tenant, User, TaxonomyNode, Question, GenerationJob, AiUsageLedger, AuditLog } = models;
const app = createApp();
const PASSWORD = 'Passw0rd!123';
type Agent = ReturnType<typeof request.agent>;
type Who = 'superAdmin' | 'admin' | 'teacher' | 'teacher2' | 'student' | 'schoolTeacher';
const agents = {} as Record<Who, Agent>;
const users = {} as Record<Who, { id: string; tenantId: string }>;
const subs: string[] = [];
let platformId: string;
let schoolId: string;

const fakeRun = { provider: 'fake' as const, retry: { sleep: async () => {} } };
const bucket = (i: number) => ({ subtopicId: subs[i]!, language: 'en' as const, difficulty: 2 });
const want = (i: number, count: number, extra: Record<string, unknown> = {}) => ({
  ...bucket(i),
  count,
  ...extra,
});

/** Put `n` published fake questions into a bucket (owner null = shared bank). */
const seedPublished = async (i: number, n: number, owner: string | null = null, seed = 99) => {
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
  await Question.update({ status: 'published', ownerTenantId: owner } as never, {
    where: { id: res.inserted.map((r) => r.id) },
  });
  await invalidatePoolCache(bucket(i));
  return res.inserted.map((r) => r.id);
};

beforeAll(async () => {
  if (!env.DB_NAME.endsWith('_test'))
    throw new Error(`Refusing to run: DB_NAME=${env.DB_NAME} must end with _test`);
  await connectRedis();
  await redis.flushdb();
  await initDb({ sync: true });
  await sequelize.query(
    `TRUNCATE ai_usage_ledger, generation_jobs, app_settings, audit_log, question_reports, question_reviews,
              question_options, questions, taxonomy_nodes, users, tenants RESTART IDENTITY CASCADE`,
  );
  resetPlatformTenantCache();
  const platform = await Tenant.create({ name: 'Prepjini', slug: 'prepjini', isPlatform: true });
  const school = await Tenant.create({ name: 'School', slug: 'school' });
  platformId = platform.id;
  schoolId = school.id;
  const list: [Who, string, string][] = [
    ['superAdmin', platformId, 'super_admin'],
    ['admin', platformId, 'content_admin'],
    ['teacher', platformId, 'teacher'],
    ['teacher2', platformId, 'teacher'],
    ['student', platformId, 'student'],
    ['schoolTeacher', schoolId, 'teacher'],
  ];
  for (const [who, tenantId, role] of list) {
    const u = await User.create({
      tenantId,
      email: `${who.toLowerCase()}@pipe.test`,
      fullName: who,
      role: role as never,
      passwordHash: await bcrypt.hash(PASSWORD, 4),
    });
    users[who] = { id: u.id, tenantId };
    const agent = request.agent(app);
    await agent
      .post('/api/v1/auth/login')
      .send({ email: `${who.toLowerCase()}@pipe.test`, password: PASSWORD })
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
  for (let i = 0; i < 12; i++) subs.push((await mk(t.id, 'subtopic', `b${i}`, `maths.arith.add.b${i}`)).id);
});

// fresh Redis per test: rate-limit windows (10/min/user) would otherwise carry over
beforeEach(async () => {
  await redis.flushdb();
});

afterAll(async () => {
  await closeQueues();
  await closeRedis();
  await closeDb();
});

describe('planner (spec §6.4, US-2.1)', () => {
  it('enough published questions → use_bank: no job, no AI call (ledger unchanged)', async () => {
    await seedPublished(0, 12);
    const res = await agents.teacher.post('/api/v1/generation/jobs').send(want(0, 10)).expect(200);
    expect(res.body.payload).toMatchObject({ action: 'use_bank', available: 12, needed: 10 });
    expect(await GenerationJob.count()).toBe(0);
    expect(await AiUsageLedger.count()).toBe(0);
  });

  it('random_per_student doubles the need; dry run creates nothing', async () => {
    const res = await agents.teacher
      .post('/api/v1/generation/plan')
      .send(want(0, 10, { mode: 'random_per_student' }))
      .expect(200);
    expect(res.body.payload).toMatchObject({
      action: 'generating',
      available: 12,
      needed: 20,
      target: 10,
      dryRun: true,
    });
    expect(await GenerationJob.count()).toBe(0);
  });

  it('20 parallel requests for one bucket → exactly one job; the rest attach to it', async () => {
    const who: Who[] = ['teacher', 'teacher2', 'admin', 'superAdmin'];
    const results = await Promise.all(
      Array.from({ length: 20 }, (_, i) =>
        agents[who[i % 4]!].post('/api/v1/generation/jobs').send(want(1, 10)),
      ),
    );
    expect(results.map((r) => r.status).sort()).toEqual([...Array(19).fill(200), 201].sort());
    const jobs = await GenerationJob.findAll({ where: { subtopicId: subs[1] } });
    expect(jobs).toHaveLength(1);
    expect(new Set(results.map((r) => r.body.payload.jobId))).toEqual(new Set([jobs[0]!.id]));
    expect(results.filter((r) => r.body.payload.action === 'attach')).toHaveLength(19);
    expect(jobs[0]!.targetCount).toBe(10);
  });

  it('a teacher over their daily quota gets 429 teacher_quota and no job', async () => {
    await agents.superAdmin
      .put('/api/v1/admin/settings')
      .send({ quotaOverrides: { [users.teacher2.id]: 5 } })
      .expect(200);
    const res = await agents.teacher2.post('/api/v1/generation/jobs').send(want(2, 10)).expect(429);
    expect(res.body).toMatchObject({ code: 'RATE_LIMITED', details: { reason: 'teacher_quota', quota: 5 } });
    expect(await GenerationJob.count({ where: { subtopicId: subs[2] } })).toBe(0);
    await agents.superAdmin.put('/api/v1/admin/settings').send({ quotaOverrides: {} }).expect(200);
  });

  it('platform budget used up → 402 BUDGET_EXCEEDED and no job', async () => {
    const row = await AiUsageLedger.create({
      tenantId: platformId,
      userId: null,
      jobId: null,
      provider: 'gemini',
      model: 'x',
      purpose: 'generate',
      costUsdMicros: 999_000_000,
      latencyMs: 1,
      success: true,
    });
    const res = await agents.teacher.post('/api/v1/generation/jobs').send(want(2, 10)).expect(402);
    expect(res.body).toMatchObject({ code: 'BUDGET_EXCEEDED', details: { reason: 'platform_budget' } });
    expect(await GenerationJob.count({ where: { subtopicId: subs[2] } })).toBe(0);
    await row.destroy();
  });

  it('students cannot generate; unknown language for the subtopic is rejected', async () => {
    await agents.student.post('/api/v1/generation/plan').send(want(2, 5)).expect(403);
    await agents.teacher
      .post('/api/v1/generation/plan')
      .send({ ...want(2, 5), language: 'sa' })
      .expect(400);
  });
});

describe('generate processor (spec §6.5, US-2.2–2.4)', () => {
  it('runs the job: checks, embeddings, verification, ledger, counters; wrong keys are flagged', async () => {
    const job = (await GenerationJob.findOne({ where: { subtopicId: subs[1] } }))!;
    expect(await runGenerationJob(job.id, { ...fakeRun, fake: { wrongKeyEvery: 3 } })).toBe('completed');
    await job.reload();
    expect(job).toMatchObject({ status: 'completed', acceptedCount: 10, producedCount: 10 });
    expect(job.flaggedCount).toBe(3);
    expect(job.finishedAt).toBeTruthy();

    const qs = await Question.findAll({ where: { generationJobId: job.id } });
    expect(qs).toHaveLength(10);
    expect(qs.filter((q) => q.status === 'auto_verified')).toHaveLength(7);
    const flagged = qs.filter((q) => q.status === 'needs_review');
    expect(flagged).toHaveLength(3);
    expect(flagged[0]!.verification).toMatchObject({
      match: false,
      promptVersion: 'v1',
      model: 'fake-verify',
    });
    const [{ n }] = (
      await sequelize.query(
        `SELECT COUNT(*)::int AS n FROM questions WHERE generation_job_id = :id AND embedding IS NOT NULL`,
        { replacements: { id: job.id }, plain: false, raw: true },
      )
    )[0] as { n: number }[];
    expect(n).toBe(10);

    const purposes = await AiUsageLedger.findAll({ where: { jobId: job.id } });
    expect(purposes.filter((r) => r.purpose === 'generate')).toHaveLength(1);
    expect(purposes.filter((r) => r.purpose === 'embed')).toHaveLength(1);
    expect(purposes.filter((r) => r.purpose === 'verify')).toHaveLength(10);
    expect(await redis.get(lockKey(bucket(1)))).toBeNull();

    const res = await agents.teacher2.get(`/api/v1/generation/jobs/${job.id}`).expect(200);
    expect(res.body.payload).toMatchObject({ status: 'completed', acceptedCount: 10, flaggedCount: 3 });
  });

  it('drops exact duplicates and near-duplicates of the bank, and counts the reasons', async () => {
    // a bank question that is the fake's first item for this bucket with one extra character:
    // new hash, same meaning (the fake seeds from subtopic + language + difficulty)
    const first = (
      await new FakeGenerator().generate({
        subject: 's',
        chapter: 'c',
        topic: 't',
        subtopic: 'b3',
        grades: [9],
        language: 'en',
        difficulty: 2,
        count: 1,
        avoidStems: [],
      })
    ).items[0]!;
    const near = await questionbank.insertGeneratedBatch(
      { tenantId: platformId, userId: users.admin.id, role: 'content_admin' },
      '00000000-0000-7000-8000-0000000000fe',
      [toBankItem({ ...first, stem: `${first.stem}!` }, bucket(3), 'seed')],
    );
    // embed the stored question the same way the pipeline embeds candidates
    const stored = (await new FakeGenerator().embed([embeddingText(`${first.stem}!`, first.options)]))
      .vectors[0]!;
    await questionbank.setEmbedding(near.inserted[0]!.id, stored);

    const res = await agents.admin.post('/api/v1/generation/jobs').send(want(3, 10)).expect(201);
    const outcome = await runGenerationJob(res.body.payload.jobId, {
      ...fakeRun,
      fake: { duplicates: true },
    });
    expect(['completed', 'partially_completed']).toContain(outcome);
    const job = (await GenerationJob.findByPk(res.body.payload.jobId))!;
    expect(job.rejectionCounts.near_dup).toBeGreaterThanOrEqual(1);
    expect(job.rejectionCounts.exact_dup).toBeGreaterThanOrEqual(1);
    expect(job.acceptedCount).toBe(10);
  });

  it('pauses when the daily budget runs out (keeps the bucket slot) and others attach', async () => {
    const res = await agents.admin.post('/api/v1/generation/jobs').send(want(4, 10)).expect(201);
    const jobId = res.body.payload.jobId as string;
    const row = await AiUsageLedger.create({
      tenantId: platformId,
      userId: null,
      jobId: null,
      provider: 'gemini',
      model: 'x',
      purpose: 'generate',
      costUsdMicros: 999_000_000,
      latencyMs: 1,
      success: true,
    });
    expect(await runGenerationJob(jobId, fakeRun)).toBe('paused');
    const job = (await GenerationJob.findByPk(jobId))!;
    expect(job.status).toBe('paused');
    expect(job.resumeAt!.getTime()).toBeGreaterThan(Date.now());
    // a paused job still owns the bucket: a new request attaches instead of starting another
    await row.destroy();
    const again = await agents.teacher.post('/api/v1/generation/jobs').send(want(4, 10)).expect(200);
    expect(again.body.payload).toMatchObject({ action: 'attach', jobId });
    // before resumeAt the delayed run is a no-op; after it, the job finishes
    expect(await runGenerationJob(jobId, fakeRun)).toBe('skipped');
    await job.update({ resumeAt: new Date(Date.now() - 1000) });
    expect(await runGenerationJob(jobId, fakeRun)).toBe('completed');
  });

  it('resumes after a crash: re-verifies questions left in `generated` without re-inserting', async () => {
    const res = await agents.admin.post('/api/v1/generation/jobs').send(want(5, 10)).expect(201);
    const jobId = res.body.payload.jobId as string;
    const g = new FakeGenerator({ seed: 4242 });
    const { items } = await g.generate({
      subject: 's',
      chapter: 'c',
      topic: 't',
      subtopic: 'x',
      grades: [9],
      language: 'en',
      difficulty: 2,
      count: 2,
      avoidStems: [],
    });
    const ins = await questionbank.insertGeneratedBatch(
      { tenantId: platformId, userId: users.admin.id, role: 'content_admin' },
      jobId,
      items.map((q) => toBankItem(q, bucket(5), 'fake-generate')),
    );
    await GenerationJob.update({ status: 'running', acceptedCount: 2, producedCount: 2 } as never, {
      where: { id: jobId },
    });
    expect(await runGenerationJob(jobId, fakeRun)).toBe('completed');
    const left = await Question.count({ where: { generationJobId: jobId, status: 'generated' } });
    expect(left).toBe(0);
    for (const { id } of ins.inserted) {
      expect((await Question.findByPk(id))!.status).toBe('auto_verified');
    }
    expect(await Question.count({ where: { generationJobId: jobId } })).toBe(10);
  });
});

describe('cancel', () => {
  it('owner or admin only; cancelled jobs do not run; the bucket is free again', async () => {
    const res = await agents.teacher.post('/api/v1/generation/jobs').send(want(6, 10)).expect(201);
    const jobId = res.body.payload.jobId as string;
    await agents.teacher2.post(`/api/v1/generation/jobs/${jobId}/cancel`).expect(403);
    const c = await agents.teacher.post(`/api/v1/generation/jobs/${jobId}/cancel`).expect(200);
    expect(c.body.payload.status).toBe('cancelled');
    await agents.teacher.post(`/api/v1/generation/jobs/${jobId}/cancel`).expect(409);
    expect(await runGenerationJob(jobId, fakeRun)).toBe('skipped');
    expect(await redis.get(lockKey(bucket(6)))).toBeNull();
    const again = await agents.teacher.post('/api/v1/generation/jobs').send(want(6, 10)).expect(201);
    expect(again.body.payload.jobId).not.toBe(jobId);
    expect(await AuditLog.count({ where: { action: 'generation.job_cancel', entityId: jobId } })).toBe(1);
  });
});

describe('authored questions: verification + similar questions (AI_VERIFY_INLINE)', () => {
  const authored = (a: number, b: number, correct: number) => ({
    ...bucket(7),
    stem: `What is the value of $${a} + ${b}$?`,
    explanation: `Add them step by step: $${a} + ${b} = ${a + b}$.`,
    options: [a + b, a + b + 1, a + b - 1, a + b + 10].map((v, i) => ({
      content: `$${v}$`,
      isCorrect: i === correct,
    })),
  });

  it('a correct key → auto_verified with an embedding; a wrong key → needs_review', async () => {
    const ok = await agents.teacher
      .post('/api/v1/questions')
      .send(authored(12, 7, 0))
      .expect(201);
    expect(ok.body.payload).toMatchObject({
      status: 'auto_verified',
      verification: { match: true, keyIndex: 0 },
    });
    const bad = await agents.teacher
      .post('/api/v1/questions')
      .send(authored(30, 8, 2))
      .expect(201);
    expect(bad.body.payload).toMatchObject({
      status: 'needs_review',
      verification: { match: false, chosenIndex: 0 },
    });
  });

  it('findSimilar returns the closest questions of the same subtopic + language', async () => {
    const a = await agents.teacher
      .post('/api/v1/questions')
      .send(authored(40, 9, 0))
      .expect(201);
    const similar = await questionbank.findSimilar(a.body.payload.id, 3);
    expect(similar.length).toBeGreaterThan(0);
    expect(similar.every((q) => q.subtopicId === subs[7] && q.id !== a.body.payload.id)).toBe(true);
  });
});

describe('pool cache is per tenant (AI-plan §4 S2 item 1)', () => {
  it("a school counts its own published questions; invalidation clears every tenant's key", async () => {
    await seedPublished(8, 3, null, 7);
    await seedPublished(8, 2, schoolId, 8);
    expect(await poolCount(bucket(8), null)).toBe(3);
    expect(await poolCount(bucket(8), schoolId)).toBe(5);
    await Question.update({ status: 'retired' } as never, {
      where: { subtopicId: subs[8], ownerTenantId: { [Op.is]: null } },
    });
    expect(await poolCount(bucket(8), schoolId)).toBe(5); // still cached
    await invalidatePoolCache(bucket(8));
    expect(await poolCount(bucket(8), null)).toBe(0);
    expect(await poolCount(bucket(8), schoolId)).toBe(2);
  });
});

describe('SSE progress (GET /generation/jobs/:id/events)', () => {
  it('finished job: one progress event, then end, then the stream closes', async () => {
    const job = (await GenerationJob.findOne({ where: { subtopicId: subs[1] } }))!;
    const res = await agents.teacher
      .get(`/api/v1/generation/jobs/${job.id}/events`)
      .buffer(true)
      .parse((r, cb) => {
        let data = '';
        r.on('data', (c: Buffer) => (data += c.toString()));
        r.on('end', () => cb(null, data));
      });
    expect(res.headers['content-type']).toContain('text/event-stream');
    expect(res.body).toContain('event: progress');
    expect(res.body).toContain('event: end');
  });

  it('running job: forwards pub/sub updates and closes on the final one', async () => {
    const created = await agents.admin.post('/api/v1/generation/jobs').send(want(9, 10)).expect(201);
    const job = (await GenerationJob.findByPk(created.body.payload.jobId))!;
    setTimeout(async () => {
      await publishProgress({ ...toJobDto(job), status: 'running', producedCount: 4 });
      await publishProgress({ ...toJobDto(job), status: 'completed', acceptedCount: 10 });
    }, 300);
    const res = await agents.admin
      .get(`/api/v1/generation/jobs/${job.id}/events`)
      .buffer(true)
      .parse((r, cb) => {
        let data = '';
        r.on('data', (c: Buffer) => (data += c.toString()));
        r.on('end', () => cb(null, data));
      });
    const events = (res.body as string).match(/^event: \w+/gm);
    expect(events).toEqual(['event: progress', 'event: progress', 'event: progress', 'event: end']);
    expect(res.body).toContain('"producedCount":4');
  });
});

describe('admin: AI usage + settings (US-2.6, US-10.1)', () => {
  it('admins see all spend by purpose and rates; teachers see their own; students are refused', async () => {
    const all = await agents.admin.get('/api/v1/admin/ai-usage').expect(200);
    expect(all.body.payload.scope).toBe('all');
    expect(all.body.payload.byPurpose.map((r: { key: string }) => r.key).sort()).toEqual([
      'embed',
      'generate',
      'verify',
    ]);
    expect(all.body.payload.acceptanceRate).toBeGreaterThan(0);
    expect(all.body.payload.verificationMismatchRate).toBeGreaterThan(0);
    const own = await agents.teacher.get('/api/v1/admin/ai-usage').expect(200);
    expect(own.body.payload.scope).toBe('own');
    expect(own.body.payload.byUser).toEqual([]);
    await agents.student.get('/api/v1/admin/ai-usage').expect(403);
  });

  it('only super admins change settings; changes are validated and audited', async () => {
    await agents.admin.get('/api/v1/admin/settings').expect(403);
    await agents.superAdmin.put('/api/v1/admin/settings').send({ dedupeSimilarity: 5 }).expect(400);
    const r = await agents.superAdmin.put('/api/v1/admin/settings').send({ poolMultiplier: 3 }).expect(200);
    expect(r.body.payload.poolMultiplier).toBe(3);
    expect(
      (await agents.superAdmin.get('/api/v1/admin/settings').expect(200)).body.payload.poolMultiplier,
    ).toBe(3);
    expect(await AuditLog.count({ where: { action: 'ai.settings_update' } })).toBeGreaterThanOrEqual(1);
    await agents.superAdmin.put('/api/v1/admin/settings').send({ poolMultiplier: 2 }).expect(200);
  });
});
