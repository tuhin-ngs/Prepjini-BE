/**
 * AI step 2 (pipeline) against real Postgres + pgvector + Redis, with the fake provider:
 * planner (use_bank / attach / generating), 20 parallel requests → 1 job, budgets and quotas,
 * the generate processor (checks, dedupe, verification, ledger), cancel, pause, resume,
 * authored-question verification, similar questions, SSE, admin usage + settings.
 * WARNING: truncates every table in the configured database (DB_NAME must end with _test).
 *
 * What it proves (AI-plan §4 S2 and §7 Testing; spec §6.1–6.6; US-2.1–2.4, US-2.6, US-10.1):
 * the whole "bank first, AI last" flow through the real HTTP API, DB and Redis. See the comment
 * above each describe/it for the exact requirement.
 *
 * How to run: `npm run test:int` or
 * `npx vitest run --project integration tests/integration/pipeline.int.test.ts`.
 * Needs: Postgres with pgvector and Redis, configured in .env.test (DB prepjini_test, Redis DB 15).
 * The integration project (vitest.config.mts) sets AI_PROVIDER=fake (no real AI, no cost) and
 * AI_VERIFY_INLINE=true (authored questions are verified inside the request; no worker runs).
 * DATA LOSS: beforeAll TRUNCATEs all app tables and beforeEach runs FLUSHDB on the Redis DB.
 * It refuses to run unless DB_NAME ends with "_test".
 *
 * IMPORTANT: tests in this file share data and run in order. For example the generate-processor
 * test runs the job created by the "20 parallel requests" test, the SSE test reads that finished
 * job, and the admin-usage test relies on ledger rows written earlier. Running a single `it` on
 * its own may fail. Each test uses its own subtopic (bucket index 0–9) where it can, so tests do
 * not count each other's questions.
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
/** The Express app, created once; supertest sends requests to it without opening a port. */
const app = createApp();
/** Password for every test user (hashed with a very low bcrypt cost to keep setup fast). */
const PASSWORD = 'Passw0rd!123';
/** A supertest agent: like a browser, it keeps the login cookie between requests. */
type Agent = ReturnType<typeof request.agent>;
/**
 * The test users. All are in the platform tenant except schoolTeacher (in the "School" tenant).
 * Only admins (superAdmin, admin, admin2) may plan / start / follow generation jobs; teachers never
 * call AI (they request questions from an admin instead).
 */
type Who = 'superAdmin' | 'admin' | 'admin2' | 'teacher' | 'teacher2' | 'student' | 'schoolTeacher';
/** One logged-in agent per user, filled in beforeAll. */
const agents = {} as Record<Who, Agent>;
/** Id + tenant id per user, filled in beforeAll. */
const users = {} as Record<Who, { id: string; tenantId: string }>;
/** Ids of the 12 subtopics b0…b11. Each test uses its own one (by index) as its bucket. */
const subs: string[] = [];
let platformId: string;
let schoolId: string;

/**
 * Options for calling runGenerationJob directly: fake provider and retries that never sleep.
 * Tests run the job processor by hand because no BullMQ worker runs during tests.
 */
const fakeRun = { provider: 'fake' as const, retry: { sleep: async () => {} } };
/** Bucket i = subtopic b<i>, English, difficulty 2. */
const bucket = (i: number) => ({ subtopicId: subs[i]!, language: 'en' as const, difficulty: 2 });
/** Request body for /generation/plan and /generation/jobs: bucket i, `count` questions, + extras (e.g. mode). */
const want = (i: number, count: number, extra: Record<string, unknown> = {}) => ({
  ...bucket(i),
  count,
  ...extra,
});

/**
 * Put `n` published fake questions into a bucket (owner null = shared bank).
 * Steps: generate n fake questions in batches of at most 10 (the per-call limit), insert them
 * with a made-up job id, mark them published (and set the owner tenant), then clear the bucket's
 * cached pool count so the next read sees them. `seed` changes the fake's numbers: use a
 * different seed when seeding the same bucket twice, otherwise the second batch would be exact
 * duplicates and be skipped. Returns the inserted ids.
 */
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

// One-time setup: safety check, empty DB + Redis, two tenants, six logged-in users, a syllabus
// with 12 subtopics.
beforeAll(async () => {
  // Safety guard: never wipe a database that is not clearly a test database.
  if (!env.DB_NAME.endsWith('_test'))
    throw new Error(`Refusing to run: DB_NAME=${env.DB_NAME} must end with _test`);
  await connectRedis();
  await redis.flushdb();
  // sync: true creates/updates the tables from the models, like a normal API boot.
  await initDb({ sync: true });
  // Start from empty tables (CASCADE: also dependent rows; RESTART IDENTITY: reset counters).
  await sequelize.query(
    `TRUNCATE ai_usage_ledger, generation_jobs, app_settings, audit_log, question_reports, question_reviews,
              question_options, questions, taxonomy_nodes, users, tenants RESTART IDENTITY CASCADE`,
  );
  // The platform tenant id is cached in memory; clear it because we just deleted that tenant.
  resetPlatformTenantCache();
  const platform = await Tenant.create({ name: 'Prepjini', slug: 'prepjini', isPlatform: true });
  const school = await Tenant.create({ name: 'School', slug: 'school' });
  platformId = platform.id;
  schoolId = school.id;
  // [who, tenant, role] for each test user.
  const list: [Who, string, string][] = [
    ['superAdmin', platformId, 'super_admin'],
    ['admin', platformId, 'content_admin'],
    ['admin2', platformId, 'content_admin'],
    ['teacher', platformId, 'teacher'],
    ['teacher2', platformId, 'teacher'],
    ['student', platformId, 'student'],
    ['schoolTeacher', schoolId, 'teacher'],
  ];
  // Create each user and log in through the real API so the agent holds a session cookie.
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
  /** Create one taxonomy node (grades 9–10, English + Hindi only, so 'sa' is NOT offered). */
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
  // 12 sibling subtopics b0…b11 = 12 independent buckets for the tests.
  for (let i = 0; i < 12; i++) subs.push((await mk(t.id, 'subtopic', `b${i}`, `maths.arith.add.b${i}`)).id);
});

// fresh Redis per test: rate-limit windows (10/min/user) would otherwise carry over
// (The generation endpoints allow 10 requests per minute per user, counted in Redis. Without this
// flush, later tests would get 429 because of requests made by earlier tests. It also clears
// bucket locks, pool-count caches and any queued BullMQ jobs; no worker runs in tests anyway.)
beforeEach(async () => {
  await redis.flushdb();
});

// Close the queues, Redis and the DB pool so the test process can exit cleanly.
afterAll(async () => {
  await closeQueues();
  await closeRedis();
  await closeDb();
});

// Spec §6.4 / US-2.1: count the bank first; only start an AI job for the shortfall; many
// requests for the same bucket share one job; budgets and quotas are checked before any AI call.
describe('planner (spec §6.4, US-2.1)', () => {
  // Scenario: bucket 0 has 12 published questions and an admin asks for 10 (fixed paper).
  // Expect: HTTP 200 with action 'use_bank'; no generation job and no ledger row exist, i.e. no
  // AI money is spent when the bank already has enough.
  it('enough published questions → use_bank: no job, no AI call (ledger unchanged)', async () => {
    await seedPublished(0, 12);
    const res = await agents.admin.post('/api/v1/generation/jobs').send(want(0, 10)).expect(200);
    expect(res.body.payload).toMatchObject({ action: 'use_bank', available: 12, needed: 10 });
    expect(await GenerationJob.count()).toBe(0);
    expect(await AiUsageLedger.count()).toBe(0);
  });

  // Scenario: same bucket 0 (12 available), but a random-per-student paper of 10 needs a pool
  // of 10 × POOL_MULTIPLIER 2 = 20. The /plan endpoint is a DRY RUN: it only answers "what would
  // happen".
  // Expect: action 'generating', needed 20, shortfall 8 rounded up to MIN_BATCH → target 10,
  // dryRun true, and still no job in the DB.
  it('random_per_student doubles the need; dry run creates nothing', async () => {
    const res = await agents.admin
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

  // Scenario (spec §6.4 race condition): 20 requests for the same empty bucket 1 arrive at the
  // same time. Without the Redis lock + the one-active-job DB index, several jobs could start
  // and we would pay for the same questions many times.
  // Steps: fire 20 POSTs in parallel, rotating over the 3 admin users (at most 7 each), so no user
  // hits the 10-requests-per-minute rate limit.
  // Expect: exactly ONE request creates the job (HTTP 201) and the other 19 attach to it
  // (HTTP 200, action 'attach') → statuses are 19 × 200 + 1 × 201. Only one job row exists for
  // the bucket, all 20 responses carry its id, and its target is 10 (not 20 × 10).
  // (This job is run later by the generate-processor test.)
  it('20 parallel requests for one bucket → exactly one job; the rest attach to it', async () => {
    const who: Who[] = ['admin', 'admin2', 'superAdmin'];
    const results = await Promise.all(
      Array.from({ length: 20 }, (_, i) =>
        agents[who[i % who.length]!].post('/api/v1/generation/jobs').send(want(1, 10)),
      ),
    );
    expect(results.map((r) => r.status).sort()).toEqual([...Array(19).fill(200), 201].sort());
    const jobs = await GenerationJob.findAll({ where: { subtopicId: subs[1] } });
    expect(jobs).toHaveLength(1);
    expect(new Set(results.map((r) => r.body.payload.jobId))).toEqual(new Set([jobs[0]!.id]));
    expect(results.filter((r) => r.body.payload.action === 'attach')).toHaveLength(19);
    expect(jobs[0]!.targetCount).toBe(10);
  });

  // Scenario: teachers no longer call AI at all (no ai.generate); they ask an admin through a
  // question request instead.
  // Expect: 403 on both the dry-run plan and the job endpoint, for any job kind; no job created.
  it('teachers cannot call /generation/plan or /generation/jobs (403) and no job is created', async () => {
    await agents.teacher.post('/api/v1/generation/plan').send(want(2, 10)).expect(403);
    await agents.teacher.post('/api/v1/generation/jobs').send(want(2, 10)).expect(403);
    await agents.teacher2
      .post('/api/v1/generation/jobs')
      .send(want(2, 5, { kind: 'exact' }))
      .expect(403);
    await agents.schoolTeacher.post('/api/v1/generation/jobs').send(want(2, 10)).expect(403);
    expect(await GenerationJob.count({ where: { subtopicId: subs[2] } })).toBe(0);
  });

  // Scenario: the platform's daily AI budget is already spent. We fake that by inserting one
  // ledger row for today with a huge cost: 999,000,000 micro-USD = $999, far above the daily
  // budget (default AI_DAILY_BUDGET_USD = $20).
  // Expect: HTTP 402 BUDGET_EXCEEDED with reason 'platform_budget' and no job. The fake row is
  // deleted afterwards so the budget is free again for the next tests.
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
    const res = await agents.admin.post('/api/v1/generation/jobs').send(want(2, 10)).expect(402);
    expect(res.body).toMatchObject({ code: 'BUDGET_EXCEEDED', details: { reason: 'platform_budget' } });
    expect(await GenerationJob.count({ where: { subtopicId: subs[2] } })).toBe(0);
    await row.destroy();
  });

  // Scenario: access and input validation.
  // Expect: a student may not even plan generation (403); and asking for Sanskrit ('sa') in a
  // subtopic that only offers en + hi is rejected as bad input (400) before any AI call.
  it('students cannot generate; unknown language for the subtopic is rejected', async () => {
    await agents.student.post('/api/v1/generation/plan').send(want(2, 5)).expect(403);
    await agents.admin
      .post('/api/v1/generation/plan')
      .send({ ...want(2, 5), language: 'sa' })
      .expect(400);
  });
});

// The worker side (spec §6.5): generate → static checks → dedupe → insert → embed → verify →
// update counters and the ledger. US-2.2 (valid questions), US-2.3 (no duplicates),
// US-2.4 (wrong keys flagged).
describe('generate processor (spec §6.5, US-2.2–2.4)', () => {
  // Scenario: run the bucket-1 job created by the "20 parallel requests" test, with a fake that
  // puts a WRONG key on every 3rd question (wrongKeyEvery: 3).
  // Expect:
  //  - job completed, 10 produced, 10 accepted, finishedAt set;
  //  - 10 questions: 7 auto_verified, 3 needs_review (items 3, 6 and 9 had wrong keys: the
  //    independent verifier disagreed, verification.match false, model 'fake-verify',
  //    promptVersion 'v1');
  //  - all 10 have an embedding stored (raw SQL count, as the embedding is hidden by default);
  //  - ledger: 1 generate call, 1 embed call (one call for the whole batch), 10 verify calls
  //    (one per question);
  //  - the Redis bucket lock is released (another job can start later);
  //  - admin2, who only ATTACHED to this job, can read it and sees the same numbers.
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
    // How many of the job's questions have an embedding (should be all 10).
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

    const res = await agents.admin2.get(`/api/v1/generation/jobs/${job.id}`).expect(200);
    expect(res.body.payload).toMatchObject({ status: 'completed', acceptedCount: 10, flaggedCount: 3 });
  });

  // Scenario (US-2.3): both kinds of duplicates must be dropped before they reach the bank.
  // Steps:
  //  1. Ask a fresh fake for the first question it would write for bucket 3 (the fake's numbers
  //     depend on subtopic name 'b3' + language + difficulty, so the job will produce the same one).
  //  2. Store that question in the bank with "!" appended to the stem. The extra character gives
  //     it a different content hash (so it is NOT an exact duplicate) while the meaning, and so the
  //     embedding, stays almost the same → it should be caught as a NEAR duplicate.
  //  3. Give the stored question its embedding (computed the same way the pipeline does).
  //  4. Start a job for bucket 3 and run it with `duplicates: true`, so the fake also repeats an
  //     item inside each batch → EXACT duplicates.
  // Expect: the job ends completed or partially_completed, records at least one near_dup and at
  // least one exact_dup rejection, and still reaches 10 accepted questions (it keeps generating
  // until the target is met).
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

  // Scenario (spec §6.1 daily budget): the budget runs out while a job is waiting to run.
  // Steps:
  //  1. Create a job for bucket 4, then insert a ledger row with a huge cost ($999) so today's
  //     platform budget is used up.
  //  2. Run the job → it must NOT call the AI; it pauses with resumeAt in the future (next
  //     midnight IST, when the budget resets).
  //  3. Delete the fake cost row. A new request for the same bucket gets 'attach' to the paused
  //     job (HTTP 200): a paused job still owns the bucket, so no second job is started.
  //  4. Running the job again before resumeAt does nothing ('skipped'); this is what happens when
  //     a delayed queue job fires early or twice.
  //  5. Move resumeAt into the past and run again → the job completes.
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
    const again = await agents.admin2.post('/api/v1/generation/jobs').send(want(4, 10)).expect(200);
    expect(again.body.payload).toMatchObject({ action: 'attach', jobId });
    // before resumeAt the delayed run is a no-op; after it, the job finishes
    expect(await runGenerationJob(jobId, fakeRun)).toBe('skipped');
    await job.update({ resumeAt: new Date(Date.now() - 1000) });
    expect(await runGenerationJob(jobId, fakeRun)).toBe('completed');
  });

  // Scenario: the worker crashed after inserting some questions but before verifying them.
  // Steps: create a job for bucket 5; insert 2 questions for it (still status `generated`, i.e.
  // not verified); mark the job running with 2 produced/accepted, as if the crash happened then.
  // Expect: running the job again completes it; no question is left in `generated`; the 2 old
  // questions are now auto_verified (re-verified, not inserted again); and the job has exactly
  // 10 questions in total (2 old + 8 new), so nothing was duplicated and no AI work was lost.
  it('resumes after a crash: re-verifies questions left in `generated` without re-inserting', async () => {
    const res = await agents.admin.post('/api/v1/generation/jobs').send(want(5, 10)).expect(201);
    const jobId = res.body.payload.jobId as string;
    // A different seed (4242) so these 2 questions differ from what the job will generate.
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

  // Scenario (regression for the crash-resume undercount): the worker crashed AFTER a batch was
  // saved to the bank but BEFORE the job row's counters were saved, so the job row still says
  // acceptedCount 0 although 2 questions exist for it.
  // Steps: create a job for bucket 10; insert 2 questions for it; DON'T update its counters;
  // run it again.
  // Expect: the worker rebuilds its counters from the bank (jobQuestionStats), so the job stops
  // at its target: exactly 10 questions and acceptedCount 10, not 12 (one extra batch).
  it('resume rebuilds counters from the bank when they were not saved (no overshoot)', async () => {
    const res = await agents.admin.post('/api/v1/generation/jobs').send(want(10, 10)).expect(201);
    const jobId = res.body.payload.jobId as string;
    const { items } = await new FakeGenerator({ seed: 777 }).generate({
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
    await questionbank.insertGeneratedBatch(
      { tenantId: platformId, userId: users.admin.id, role: 'content_admin' },
      jobId,
      items.map((q) => toBankItem(q, bucket(10), 'fake-generate')),
    );
    expect(await runGenerationJob(jobId, fakeRun)).toBe('completed');
    expect(await Question.count({ where: { generationJobId: jobId } })).toBe(10);
    expect((await GenerationJob.findByPk(jobId))!.acceptedCount).toBe(10);
  });
});

describe('cancel', () => {
  // Scenario: an admin starts a job for bucket 6 (only admins can generate now).
  // Expect: a teacher cannot cancel it (403: no generation access at all); the owner admin can
  // (200, status 'cancelled'); cancelling again, even by another admin, is a conflict (409,
  // already finished); running the cancelled job does nothing ('skipped', no AI spend); the Redis
  // bucket lock is gone, so a new request starts a NEW job (201, different id); and exactly one
  // 'generation.job_cancel' audit entry was written for the cancelled job. Finally another admin
  // (admin2, not the owner) cancels that second job: admins may cancel any job.
  it('owner admin can cancel, teachers cannot; cancelled jobs do not run; the bucket is free again', async () => {
    const res = await agents.admin.post('/api/v1/generation/jobs').send(want(6, 10)).expect(201);
    const jobId = res.body.payload.jobId as string;
    await agents.teacher.post(`/api/v1/generation/jobs/${jobId}/cancel`).expect(403);
    const c = await agents.admin.post(`/api/v1/generation/jobs/${jobId}/cancel`).expect(200);
    expect(c.body.payload.status).toBe('cancelled');
    await agents.admin.post(`/api/v1/generation/jobs/${jobId}/cancel`).expect(409);
    await agents.admin2.post(`/api/v1/generation/jobs/${jobId}/cancel`).expect(409);
    expect(await runGenerationJob(jobId, fakeRun)).toBe('skipped');
    expect(await redis.get(lockKey(bucket(6)))).toBeNull();
    const again = await agents.admin.post('/api/v1/generation/jobs').send(want(6, 10)).expect(201);
    expect(again.body.payload.jobId).not.toBe(jobId);
    expect(await AuditLog.count({ where: { action: 'generation.job_cancel', entityId: jobId } })).toBe(1);
    const other = await agents.admin2
      .post(`/api/v1/generation/jobs/${again.body.payload.jobId}/cancel`)
      .expect(200);
    expect(other.body.payload.status).toBe('cancelled');
  });
});

// Teacher-authored questions are verified by the same AI (US-2.4, AI-plan S2 item 4). In tests
// AI_VERIFY_INLINE=true, so verification finishes inside the POST /questions request and the
// response already shows the result.
describe('authored questions: verification + similar questions (AI_VERIFY_INLINE)', () => {
  /**
   * Body for POST /questions in bucket 7: "What is a + b?" with options
   * [a+b, a+b+1, a+b−1, a+b+10]. The TRUE answer is always option 0; `correct` is the option
   * the teacher MARKS as correct (pass something other than 0 to plant a wrong key).
   */
  const authored = (a: number, b: number, correct: number) => ({
    ...bucket(7),
    stem: `What is the value of $${a} + ${b}$?`,
    explanation: `Add them step by step: $${a} + ${b} = ${a + b}$.`,
    options: [a + b, a + b + 1, a + b - 1, a + b + 10].map((v, i) => ({
      content: `$${v}$`,
      isCorrect: i === correct,
    })),
  });

  // Expect: 12 + 7 with the key on option 0 (correct) → the fake verifier also picks 0 →
  // auto_verified, match true. 30 + 8 with the key on option 2 (wrong) → the verifier picks
  // option 0 (the real answer 38) → match false → needs_review, so a human checks it.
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

  // Scenario: author a third question in bucket 7 (the two above are already there with
  // embeddings), then ask for its 3 most similar questions (used by reviewers to spot repeats).
  // Expect: at least one result; all results are from the same subtopic (b7) and the question
  // itself is never in its own "similar" list.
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

// The planner's "how many published questions are available" count is cached in Redis per
// tenant (each school sees the shared bank + its own questions).
describe('pool cache is per tenant (AI-plan §4 S2 item 1)', () => {
  // Steps / expectations:
  //  1. Bucket 8 gets 3 shared questions (owner null, seed 7) and 2 owned by the school (seed 8,
  //     so they are not exact duplicates of the first 3 and are not skipped).
  //  2. Shared-only view (tenant null) counts 3; the school counts 3 shared + 2 own = 5.
  //  3. Retire the 3 shared questions directly in the DB. The school's count is still 5,
  //     because it is served from the cache (proves the cache is used).
  //  4. invalidatePoolCache(bucket) must clear the cached count of EVERY tenant: now the shared
  //     view is 0 and the school sees only its own 2.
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

// Live progress for the UI via Server-Sent Events. The test reads the whole raw stream as text
// (buffer + a custom parse that concatenates chunks until the server closes the connection).
describe('SSE progress (GET /generation/jobs/:id/events)', () => {
  // Scenario: open the stream for the bucket-1 job, which already completed in the
  // generate-processor test.
  // Expect: content-type text/event-stream; one 'progress' event with the current state, then an
  // 'end' event, and the server closes the stream (otherwise this request would hang).
  it('finished job: one progress event, then end, then the stream closes', async () => {
    const job = (await GenerationJob.findOne({ where: { subtopicId: subs[1] } }))!;
    const res = await agents.admin2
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

  // Scenario: a job that is still queued (bucket 9). Progress updates travel through Redis
  // pub/sub (in production they come from the worker; here we publish them by hand).
  // Steps: after 300 ms (enough time for the SSE request to connect and subscribe) publish a
  // 'running' update (4 produced) and then a final 'completed' update.
  // Expect, in order: progress (the initial snapshot sent on connect), progress (running),
  // progress (completed), then end, after which the stream closes. The running update's
  // "producedCount":4 must appear in the stream.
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
    // Every "event: <name>" line in the stream, in order.
    const events = (res.body as string).match(/^event: \w+/gm);
    expect(events).toEqual(['event: progress', 'event: progress', 'event: progress', 'event: end']);
    expect(res.body).toContain('"producedCount":4');
  });
});

describe('admin: AI usage + settings (US-2.6, US-10.1)', () => {
  // Scenario (US-2.6 AI usage report), using the ledger rows and jobs from the earlier tests.
  // Expect: a content admin sees scope 'all', with spend split by purpose (embed, generate,
  // verify), an acceptance rate > 0 and a verification-mismatch rate > 0 (the wrong keys
  // flagged earlier). Teachers never call AI any more, so they (and students) are refused (403).
  it('admins see all spend by purpose and rates; teachers and students are refused', async () => {
    const all = await agents.admin.get('/api/v1/admin/ai-usage').expect(200);
    expect(all.body.payload.scope).toBe('all');
    expect(all.body.payload.byPurpose.map((r: { key: string }) => r.key).sort()).toEqual([
      'embed',
      'generate',
      'verify',
    ]);
    expect(all.body.payload.acceptanceRate).toBeGreaterThan(0);
    expect(all.body.payload.verificationMismatchRate).toBeGreaterThan(0);
    await agents.teacher.get('/api/v1/admin/ai-usage').expect(403);
    await agents.student.get('/api/v1/admin/ai-usage').expect(403);
  });

  // Scenario (US-10.1 AI settings): only super admins may read or change AI settings.
  // Expect: a content admin gets 403 even for GET; an invalid value (dedupeSimilarity 5, the
  // allowed range is 0.5–1) is rejected with 400; a valid change (poolMultiplier 3) is saved,
  // returned, readable again, and written to the audit log ('ai.settings_update').
  // Finally poolMultiplier is set back to the default 2 so other tests are not affected.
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
