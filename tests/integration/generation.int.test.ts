/**
 * AI step 1 (foundation) against real Postgres + pgvector:
 * AI tables, the one-active-job guard, ledger metering, and that questions.embedding
 * survives a re-sync (sync({alter}) drops columns a model does not declare).
 * WARNING: truncates every table in the configured database (DB_NAME must end with _test).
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
let tenantId: string;
let userId: string;
let subtopicId: string;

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
  tenantId = platform.id;
  const admin = await User.create({
    tenantId,
    email: 'ai-admin@test.local',
    fullName: 'AI Admin',
    role: 'content_admin',
    passwordHash: await bcrypt.hash('Passw0rd!123', 4),
  });
  userId = admin.id;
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
  subtopicId = (await mk(t.id, 'subtopic', 'twodigit', 'maths.arith.add.twodigit')).id;
});

afterAll(async () => {
  await closeQueues();
  await closeRedis();
  await closeDb();
});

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
  it('writes one row per attempt with the right purpose, incl. failed retries', async () => {
    const jobRow = await job('queued');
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
    await jobRow.update({ status: 'completed' });
  });
});

describe('questions.embedding (pgvector)', () => {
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

    const [row] = await sequelize.query<{ id: string; distance: number }>(
      `SELECT id, embedding <=> :v::vector AS distance FROM questions
        WHERE embedding IS NOT NULL ORDER BY embedding <=> :v::vector LIMIT 1`,
      { replacements: { v: toPgVector(vectors[0]) }, type: QueryTypes.SELECT },
    );
    expect(row.id).toBe(res.inserted[0].id);
    expect(Number(row.distance)).toBeCloseTo(0, 5);
  });
});
