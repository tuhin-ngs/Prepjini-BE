/**
 * AI step 1 (foundation) against real Postgres + pgvector:
 * AI tables, the one-active-job guard, ledger metering, and that questions.embedding
 * survives a re-sync (sync({alter}) drops columns a model does not declare).
 * WARNING: truncates every table in the configured database (DB_NAME must end with _test).
 *
 * What it proves (AI-plan §4 S1 foundation, §7 Testing; spec §6.1 "every call is metered", §6.4):
 * - generation_jobs: the database itself (a partial unique index) allows only ONE active job
 *   (queued / running / paused) per bucket, and its CHECK constraint rejects unknown statuses.
 * - ai_usage_ledger: the metered generator writes one row per provider attempt, failed retries
 *   included, with the right purpose, provider, tenant and user.
 * - questions.embedding: a pgvector column that can be written, searched by cosine distance, is
 *   hidden from normal reads, and is NOT dropped when the API boots and re-syncs the models.
 *
 * How to run: `npm run test:int` (runs all integration tests, one file at a time) or
 * `npx vitest run --project integration tests/integration/generation.int.test.ts`.
 * Needs: a running Postgres with the pgvector extension and Redis, configured in .env.test
 * (DB prepjini_test, Redis DB 15). The integration project sets AI_PROVIDER=fake, so no real AI
 * is called and nothing costs money.
 * DATA LOSS: beforeAll runs FLUSHDB on the Redis DB and TRUNCATEs all app tables. It refuses to
 * run unless DB_NAME ends with "_test", so a dev or prod database can never be wiped by mistake.
 */
import bcrypt from 'bcryptjs';
import { QueryTypes } from 'sequelize';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { env } from '../../src/config/env';
import { closeRedis, connectRedis, redis } from '../../src/config/redis';
import { closeQueues } from '../../src/config/queue.config';
import { sequelize } from '../../src/config/db.config';
import { closeDb, initDb, models } from '../../src/db';
import { embeddingText, toPgVector } from '../../src/ai';
import { FakeGenerator } from '../../src/ai/fake';
import { createMeteredGenerator } from '../../src/modules/generation/ledger';
import { toBankItem } from '../../src/modules/generation/mapper';
import { resetPlatformTenantCache } from '../../src/modules/identity/repo';
import { insertGeneratedBatch } from '../../src/modules/questionbank/service';

const { Tenant, User, TaxonomyNode, Question, GenerationJob, AiUsageLedger } = models;
/** The platform tenant created in beforeAll (owner of the shared bank). */
let tenantId: string;
/** A content admin user in the platform tenant; used as job requester and ledger user. */
let userId: string;
/** The one subtopic (maths › arith › add › twodigit, grades 9–10, en + hi) all tests use. */
let subtopicId: string;

// One-time setup: safety check, clean Redis + DB, then minimal fixtures (tenant, user, syllabus).
beforeAll(async () => {
  // Safety guard: never wipe a database that is not clearly a test database.
  if (!env.DB_NAME.endsWith('_test'))
    throw new Error(`Refusing to run: DB_NAME=${env.DB_NAME} must end with _test`);
  await connectRedis();
  // Empty the test Redis DB (15): no leftover locks, caches or rate-limit counters.
  await redis.flushdb();
  // sync: true creates/updates the tables from the models, like a normal API boot.
  await initDb({ sync: true });
  // Start from empty tables. CASCADE also clears rows that reference these tables;
  // RESTART IDENTITY resets auto-increment counters.
  await sequelize.query(
    `TRUNCATE ai_usage_ledger, generation_jobs, app_settings, audit_log, question_reports, question_reviews,
              question_options, questions, taxonomy_nodes, users, tenants RESTART IDENTITY CASCADE`,
  );
  // The platform tenant id is cached in memory; clear it because we just deleted that tenant.
  resetPlatformTenantCache();
  const platform = await Tenant.create({ name: 'Prepjini', slug: 'prepjini', isPlatform: true });
  tenantId = platform.id;
  const admin = await User.create({
    tenantId,
    email: 'ai-admin@test.local',
    fullName: 'AI Admin',
    role: 'content_admin',
    // bcrypt cost 4 (very low) only to keep the test fast; nobody logs in in this file.
    passwordHash: await bcrypt.hash('Passw0rd!123', 4),
  });
  userId = admin.id;
  /**
   * Create one taxonomy node. `path` is the dotted ltree path (e.g. maths.arith.add).
   * Every node is for grades 9–10 in English and Hindi. `as never` skips the strict model
   * typing for this test-only helper.
   */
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
  // Build subject → chapter → topic → subtopic; questions and jobs hang off the subtopic.
  const s = await mk(null, 'subject', 'maths', 'maths');
  const c = await mk(s.id, 'chapter', 'arith', 'maths.arith');
  const t = await mk(c.id, 'topic', 'add', 'maths.arith.add');
  subtopicId = (await mk(t.id, 'subtopic', 'twodigit', 'maths.arith.add.twodigit')).id;
});

// Close the BullMQ queues, Redis and the DB pool so the test process can exit cleanly.
afterAll(async () => {
  await closeQueues();
  await closeRedis();
  await closeDb();
});

/**
 * Insert a generation_jobs row with the given status for the shared bucket
 * (subtopic, English, difficulty 2), as an on-demand job for 10 questions.
 * All jobs use the SAME bucket, so at most one of them may be active at a time. That is why
 * every test below finishes by moving its job to a final status (completed / cancelled / failed):
 * otherwise the next test's job('queued') would hit the one-active-job index.
 */
const job = (status: string) =>
  GenerationJob.create({
    tenantId,
    requestedBy: userId,
    subtopicId,
    language: 'en',
    difficulty: 2,
    kind: 'on_demand',
    requestedCount: 10,
    availableCount: 0,
    targetCount: 10,
    status: status as never,
    promptVersion: 'v1',
  });

describe('generation_jobs', () => {
  // Scenario (spec §6.4): many teachers asking for the same bucket at once must start only ONE
  // job. The app uses a Redis lock, and the DB backs it up with a partial unique index on
  // (bucket) WHERE status IN (queued, running, paused).
  // Steps / expectations:
  //  1. a queued job exists → creating a running one for the same bucket fails;
  //  2. move it to paused (still "active") → a new queued one still fails;
  //  3. move it to completed (not active) → a new queued job is allowed, with a new id;
  //  4. cancel that second job so later tests start with no active job.
  it('allows only one queued/running/paused job per bucket (partial unique index)', async () => {
    const first = await job('queued');
    await expect(job('running')).rejects.toThrow();
    await first.update({ status: 'paused' });
    await expect(job('queued')).rejects.toThrow();
    await first.update({ status: 'completed' });
    const second = await job('queued');
    expect(second.id).not.toBe(first.id);
    await second.update({ status: 'cancelled' });
  });

  // Scenario: bypass the Sequelize model and write a bad status with raw SQL.
  // Expect: Postgres itself rejects it via the generation_jobs_status_check constraint, so even
  // a buggy script or manual SQL cannot store an unknown status. Then the job is set to
  // 'failed' (not active) so it does not block later tests.
  it('rejects an unknown status (CHECK constraint, not just the model)', async () => {
    const j = await job('queued');
    await expect(
      sequelize.query(`UPDATE generation_jobs SET status = 'bogus' WHERE id = :id`, {
        replacements: { id: j.id },
      }),
    ).rejects.toThrow(/generation_jobs_status_check/);
    await j.update({ status: 'failed' });
  });
});

describe('ai_usage_ledger metering', () => {
  // Scenario (spec §6.1 "every call is metered"): a metered fake generator whose FIRST provider
  // call fails with a transient error (failTimes: 1); retries do not really sleep.
  // Steps: generate 3 questions (1st attempt fails, retry succeeds), verify one, embed all.
  // Expect: exactly 4 ledger rows for this job, oldest first: generate (failed), generate (ok),
  // verify (ok), embed (ok). Failed attempts are recorded too, because providers can bill them
  // and the daily budget must see real spend. Every row has provider 'fake' and the right
  // tenant + user; the in-memory totals agree (4 calls, 1 failed).
  it('writes one row per attempt with the right purpose, incl. failed retries', async () => {
    const jobRow = await job('queued');
    // Who the AI spend is charged to (tenant, user and job).
    const ctx = { tenantId, userId, jobId: jobRow.id };
    const { generator, totals } = createMeteredGenerator(ctx, {
      provider: 'fake',
      fake: { failTimes: 1 },
      retry: { sleep: async () => {} },
    });
    const { items } = await generator.generate({
      subject: 'Maths',
      chapter: 'Arithmetic',
      topic: 'Addition',
      subtopic: 'Two-digit',
      grades: [9, 10],
      language: 'en',
      difficulty: 2,
      count: 3,
      avoidStems: [],
    });
    await generator.verify({ stem: items[0].stem, options: items[0].options, language: 'en', grades: [9] });
    await generator.embed(items.map((q) => embeddingText(q.stem, q.options)));

    const rows = await AiUsageLedger.findAll({ where: { jobId: jobRow.id }, order: [['createdAt', 'ASC']] });
    expect(rows.map((r) => [r.purpose, r.success])).toEqual([
      ['generate', false],
      ['generate', true],
      ['verify', true],
      ['embed', true],
    ]);
    expect(rows.every((r) => r.provider === 'fake' && r.tenantId === tenantId && r.userId === userId)).toBe(
      true,
    );
    expect(totals.calls).toBe(4);
    expect(totals.failedCalls).toBe(1);
    // Finish the job so it does not block the bucket for other tests.
    await jobRow.update({ status: 'completed' });
  });
});

describe('questions.embedding (pgvector)', () => {
  // Scenario: near-duplicate detection stores a 768-number vector per question in
  // questions.embedding (pgvector type) and searches by cosine distance (the `<=>` operator).
  // Steps:
  //  1. generate 2 fake questions and insert them into the shared bank (insertGeneratedBatch,
  //     with a made-up job id);
  //  2. embed them and write each vector with raw SQL (`:v::vector` casts the text to pgvector);
  //  3. a normal Question.findByPk must NOT load the embedding (default scope leaves it out,
  //     because it is ~10 KB per row and almost no code needs it);
  //  4. run initDb({ sync: true }) again, which is what every API boot does. sync({alter}) drops
  //     columns that a model does not declare, so this proves the model declares `embedding`
  //     and the vectors are not lost on restart;
  //  5. search for the nearest vector to question 1's vector → question 1 itself, distance ≈ 0.
  it('stores a vector, finds it by cosine distance, and survives a re-sync', async () => {
    const fake = new FakeGenerator();
    const { items } = await fake.generate({
      subject: 'Maths',
      chapter: 'A',
      topic: 'B',
      subtopic: 'C',
      grades: [9],
      language: 'en',
      difficulty: 1,
      count: 2,
      avoidStems: [],
    });
    // Difficulty 1 (not 2) so these questions do not mix with anything else in the bucket.
    const bucket = { subtopicId, language: 'en' as const, difficulty: 1 };
    const res = await insertGeneratedBatch(
      { tenantId, userId, role: 'content_admin' },
      '00000000-0000-7000-8000-0000000000aa',
      items.map((q) => toBankItem(q, bucket, 'fake-generate')),
    );
    expect(res.inserted).toHaveLength(2);
    const { vectors } = await fake.embed(items.map((q) => embeddingText(q.stem, q.options)));
    for (const [i, ins] of res.inserted.entries()) {
      await sequelize.query(`UPDATE questions SET embedding = :v::vector WHERE id = :id`, {
        replacements: { v: toPgVector(vectors[i]), id: ins.id },
      });
    }

    // a normal read leaves the ~10 KB vector out (default scope)
    const plain = await Question.findByPk(res.inserted[0].id);
    expect(plain!.get('embedding')).toBeUndefined();

    await initDb({ sync: true }); // what every API boot does

    // Nearest neighbour by cosine distance (<=>): 0 = same direction, 2 = opposite.
    const [row] = await sequelize.query<{ id: string; distance: number }>(
      `SELECT id, embedding <=> :v::vector AS distance FROM questions
        WHERE embedding IS NOT NULL ORDER BY embedding <=> :v::vector LIMIT 1`,
      { replacements: { v: toPgVector(vectors[0]) }, type: QueryTypes.SELECT },
    );
    expect(row.id).toBe(res.inserted[0].id);
    expect(Number(row.distance)).toBeCloseTo(0, 5);
  });
});
