/**
 * S0 integration tests: real Postgres (prepjini_test) + Redis (db from .env.test).
 * Run: npm run test:int   (see README "Integration tests" for .env.test)
 *
 * WARNING: truncates every table in the configured database. It refuses to run unless
 * DB_NAME ends with "_test".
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

const { Tenant, User, TaxonomyNode, Question, QuestionOption, AuditLog } = models;
const app = createApp();
const PASSWORD = 'Passw0rd!123';

let platformTenantId: string;
let otherTenantUserId: string;

const makeUser = async (tenantId: string, email: string, role: 'super_admin' | 'teacher' | 'student') =>
  User.create({
    tenantId,
    email,
    fullName: email.split('@')[0]!,
    role,
    passwordHash: await bcrypt.hash(PASSWORD, 4),
  });

const loginAgent = async (email: string) => {
  const agent = request.agent(app);
  const res = await agent.post('/api/v1/auth/login').send({ email, password: PASSWORD });
  expect(res.status).toBe(200);
  return agent;
};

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
  const school = await Tenant.create({ name: 'Other School', slug: 'other-school' });
  platformTenantId = platform.id;
  await makeUser(platform.id, 'admin@test.local', 'super_admin');
  await makeUser(platform.id, 'teacher@test.local', 'teacher');
  otherTenantUserId = (await makeUser(school.id, 'outsider@test.local', 'teacher')).id;
});

afterAll(async () => {
  await closeQueues();
  await closeRedis();
  await closeDb();
});

describe('schema bootstrap', () => {
  it('is idempotent: a second sync + bootstrap succeeds', async () => {
    await expect(initDb({ sync: true })).resolves.toBeUndefined();
  });

  it('created the spec indexes', async () => {
    const [rows] = await sequelize.query(
      `SELECT indexname FROM pg_indexes WHERE schemaname = 'public' AND indexname IN
       ('q_bucket','q_hash_live','q_stem_trgm','taxonomy_path_gist','taxonomy_name_trgm','taxonomy_grades_gin',
        'users_email_uq')`,
    );
    expect(rows).toHaveLength(7);
  });

  it('ids are UUID v7: from Node on create, and from the DB default on raw SQL inserts', async () => {
    const V7 = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
    expect(platformTenantId).toMatch(V7);

    const [[raw]] = (await sequelize.query(
      `INSERT INTO tenants (name, slug) VALUES ('Raw SQL', 'raw-sql') RETURNING id`,
    )) as [{ id: string }[], unknown];
    expect(raw!.id).toMatch(V7);
    const ms = parseInt(raw!.id.replace(/-/g, '').slice(0, 12), 16);
    expect(Math.abs(Date.now() - ms)).toBeLessThan(60_000);
    await sequelize.query(`DELETE FROM tenants WHERE id = :id`, { replacements: { id: raw!.id } });
  });
});

describe('auth', () => {
  it('signup → cookie → /me as student', async () => {
    const agent = request.agent(app);
    const res = await agent
      .post('/api/v1/auth/signup')
      .send({ fullName: 'New Student', email: 'NEW.Student@Test.local', password: PASSWORD, grade: 9 });
    expect(res.status).toBe(201);
    expect(res.headers['set-cookie']?.[0]).toMatch(/^jwt=.*HttpOnly.*SameSite=Strict/i);
    expect(res.body.payload.user).toMatchObject({
      email: 'new.student@test.local',
      role: 'student',
      grade: 9,
    });
    expect(JSON.stringify(res.body)).not.toMatch(/password/i);

    const me = await agent.get('/api/v1/auth/me');
    expect(me.status).toBe(200);
    expect(me.body.payload.user.tenantId).toBe(platformTenantId);
    expect(me.body.payload.capabilities).toContain('assignment.take');

    const audit = await AuditLog.findOne({
      where: { action: 'user.signup', entityId: me.body.payload.user.id },
    });
    expect(audit).not.toBeNull();
  });

  it('duplicate signup → 409 CONFLICT (email is case-insensitive)', async () => {
    const res = await request(app)
      .post('/api/v1/auth/signup')
      .send({ fullName: 'Dup', email: 'TEACHER@test.local', password: PASSWORD });
    expect(res.status).toBe(409);
    expect(res.body.code).toBe('CONFLICT');
  });

  it('wrong password → 401 with a generic message', async () => {
    const res = await request(app)
      .post('/api/v1/auth/login')
      .send({ email: 'teacher@test.local', password: 'nope-nope' });
    expect(res.status).toBe(401);
    expect(res.body.message).toBe('Invalid email or password');
  });

  it('logout clears the cookie', async () => {
    const agent = await loginAgent('teacher@test.local');
    await agent.post('/api/v1/auth/logout').expect(200);
    expect((await agent.get('/api/v1/auth/me')).status).toBe(401);
  });

  it('suspended user is rejected immediately, even with a valid token', async () => {
    const user = await makeUser(platformTenantId, 'suspend-me@test.local', 'teacher');
    const agent = await loginAgent('suspend-me@test.local');
    await user.update({ status: 'suspended' });
    expect((await agent.get('/api/v1/auth/me')).status).toBe(401);
  });

  it('reset-password with an unknown token → 400', async () => {
    const res = await request(app)
      .post('/api/v1/auth/reset-password')
      .send({ token: 'x'.repeat(43), password: 'An0therPassw0rd' });
    expect(res.status).toBe(400);
  });

  it('5 failed logins lock that email for 15 min, even with the right password', async () => {
    await makeUser(platformTenantId, 'lockme@test.local', 'teacher');
    const attempt = (password: string) =>
      request(app).post('/api/v1/auth/login').send({ email: 'lockme@test.local', password });

    for (let i = 0; i < 5; i++) expect((await attempt('wrong-password')).status).toBe(401);
    const locked = await attempt(PASSWORD);
    expect(locked.status).toBe(429);
    expect(locked.body.code).toBe('RATE_LIMITED');
    const retryAfter = Number(locked.headers['retry-after']);
    expect(retryAfter).toBeGreaterThan(14 * 60);
    expect(retryAfter).toBeLessThanOrEqual(15 * 60);
    expect(locked.body.details.retryAfterSec).toBe(retryAfter);

    // other accounts on the same IP are not affected
    expect(
      (
        await request(app)
          .post('/api/v1/auth/login')
          .send({ email: 'teacher@test.local', password: PASSWORD })
      ).status,
    ).toBe(200);
    await redis.flushdb(); // don't leak the lock into later tests
  });

  it('a successful login clears the failed-attempt count', async () => {
    await makeUser(platformTenantId, 'resetme@test.local', 'teacher');
    const attempt = (password: string) =>
      request(app).post('/api/v1/auth/login').send({ email: 'resetme@test.local', password });

    for (let i = 0; i < 4; i++) expect((await attempt('wrong-password')).status).toBe(401);
    expect((await attempt(PASSWORD)).status).toBe(200);
    for (let i = 0; i < 4; i++) expect((await attempt('wrong-password')).status).toBe(401); // not locked
    await redis.flushdb();
  });

  it('unknown emails are locked the same way (no hint whether an account exists)', async () => {
    const attempt = () =>
      request(app)
        .post('/api/v1/auth/login')
        .send({ email: 'nobody@test.local', password: 'wrong-password' });
    for (let i = 0; i < 5; i++) expect((await attempt()).status).toBe(401);
    expect((await attempt()).status).toBe(429);
    await redis.flushdb();
  });

  it('login is limited to 100 requests per minute per IP', async () => {
    // The window is the clock minute: start early in a minute so all 101 requests share one window.
    const secInMinute = new Date().getSeconds();
    if (secInMinute > 45) await new Promise((r) => setTimeout(r, (61 - secInMinute) * 1000));
    // empty bodies: the IP limiter runs before validation, so each request counts but stays fast
    const statuses: number[] = [];
    for (let i = 0; i < 101; i++)
      statuses.push((await request(app).post('/api/v1/auth/login').send({})).status);
    expect(statuses.slice(0, 100).every((s) => s === 400)).toBe(true);
    expect(statuses[100]).toBe(429);
    await redis.flushdb();
  });
});

describe('admin users: RBAC, audit, tenant scoping', () => {
  it('teacher → 403 FORBIDDEN', async () => {
    const agent = await loginAgent('teacher@test.local');
    const res = await agent.get('/api/v1/admin/users');
    expect(res.status).toBe(403);
    expect(res.body.code).toBe('FORBIDDEN');
  });

  it('super admin creates a teacher, change is audited', async () => {
    const agent = await loginAgent('admin@test.local');
    const res = await agent.post('/api/v1/admin/users').send({
      fullName: 'Created Teacher',
      email: 'created@test.local',
      password: PASSWORD,
      role: 'teacher',
    });
    expect(res.status).toBe(201);
    const id = res.body.payload.id;

    const patched = await agent.patch(`/api/v1/admin/users/${id}`).send({ role: 'content_admin' });
    expect(patched.status).toBe(200);
    expect(patched.body.payload.role).toBe('content_admin');

    const rows = await AuditLog.findAll({ where: { entityId: id }, order: [['id', 'ASC']] });
    expect(rows.map((r) => r.action)).toEqual(['user.create', 'user.role_change']);
    expect(JSON.stringify(rows.map((r) => r.after))).not.toMatch(/passwordHash|password_hash/);
  });

  it('cannot change own role', async () => {
    const agent = await loginAgent('admin@test.local');
    const me = await agent.get('/api/v1/auth/me');
    const res = await agent.patch(`/api/v1/admin/users/${me.body.payload.user.id}`).send({ role: 'teacher' });
    expect(res.status).toBe(409);
  });

  it('cannot read or list users from another tenant', async () => {
    const agent = await loginAgent('admin@test.local');
    expect((await agent.get(`/api/v1/admin/users/${otherTenantUserId}`)).status).toBe(404);
    expect(
      (await agent.patch(`/api/v1/admin/users/${otherTenantUserId}`).send({ fullName: 'Hacked' })).status,
    ).toBe(404);

    const list = await agent.get('/api/v1/admin/users?limit=100');
    const emails = list.body.payload.items.map((u: { email: string }) => u.email);
    expect(emails).toContain('teacher@test.local');
    expect(emails).not.toContain('outsider@test.local');
  });

  it('paginates with a cursor', async () => {
    const agent = await loginAgent('admin@test.local');
    const first = await agent.get('/api/v1/admin/users?limit=2');
    expect(first.body.payload.items).toHaveLength(2);
    expect(first.body.payload.nextCursor).toBeTruthy();
    const second = await agent.get(`/api/v1/admin/users?limit=2&cursor=${first.body.payload.nextCursor}`);
    const ids = new Set(
      [...first.body.payload.items, ...second.body.payload.items].map((u: { id: string }) => u.id),
    );
    expect(ids.size).toBe(first.body.payload.items.length + second.body.payload.items.length);
  });
});

describe('question constraints (bootstrap.sql)', () => {
  let subtopicId: string;

  beforeAll(async () => {
    const subject = await TaxonomyNode.create({
      parentId: null,
      level: 'subject',
      name: 'Maths',
      slug: 'maths',
      path: 'maths',
    });
    const chapter = await TaxonomyNode.create({
      parentId: subject.id,
      level: 'chapter',
      name: 'Trig',
      slug: 'trig',
      path: 'maths.trig',
    });
    const topic = await TaxonomyNode.create({
      parentId: chapter.id,
      level: 'topic',
      name: 'Heights',
      slug: 'heights',
      path: 'maths.trig.heights',
    });
    const sub = await TaxonomyNode.create({
      parentId: topic.id,
      level: 'subtopic',
      name: 'Elevation',
      slug: 'elevation',
      path: 'maths.trig.heights.elevation',
    });
    subtopicId = sub.id;
  });

  const insertQuestion = (hash: string, options: { correct: boolean }[]) =>
    sequelize.transaction(async (t) => {
      const q = await Question.create(
        {
          subtopicId,
          language: 'en',
          difficulty: 2,
          stem: 'What is $\\tan 45^\\circ$?',
          explanation: 'By definition it is 1.',
          source: 'teacher',
          status: 'generated',
          contentHash: hash.padEnd(64, '0'),
        },
        { transaction: t },
      );
      await QuestionOption.bulkCreate(
        options.map((o, i) => ({
          questionId: q.id,
          canonicalPos: i,
          content: `opt ${i}`,
          isCorrect: o.correct,
        })),
        { transaction: t },
      );
      return q;
    });

  it('accepts exactly 4 options with 1 correct', async () => {
    await expect(
      insertQuestion('a1', [{ correct: true }, { correct: false }, { correct: false }, { correct: false }]),
    ).resolves.toBeTruthy();
  });

  it('rejects 3 options at commit', async () => {
    await expect(
      insertQuestion('a2', [{ correct: true }, { correct: false }, { correct: false }]),
    ).rejects.toThrow(/exactly 4 options/);
  });

  it('rejects 2 correct options at commit', async () => {
    await expect(
      insertQuestion('a3', [{ correct: true }, { correct: true }, { correct: false }, { correct: false }]),
    ).rejects.toThrow(/exactly 1 correct/);
  });

  it('rejects a question with no options', async () => {
    await expect(insertQuestion('a4', [])).rejects.toThrow(/exactly 4 options/);
  });

  it('q_hash_live blocks a duplicate live question but allows one after retiring', async () => {
    const four = [{ correct: true }, { correct: false }, { correct: false }, { correct: false }];
    const q = await insertQuestion('b1', four);
    await expect(insertQuestion('b1', four)).rejects.toThrow();
    await q.update({ status: 'retired', retiredReason: 'test' });
    await expect(insertQuestion('b1', four)).resolves.toBeTruthy();
  });

  it('CHECK constraints reject invalid values written with raw SQL', async () => {
    await expect(
      sequelize.query(`UPDATE users SET role = 'hacker' WHERE email = 'teacher@test.local'`),
    ).rejects.toThrow(/users_role_check/);
  });

  it('taxonomy grades: default {}, values limited to 1–12', async () => {
    const sub = await TaxonomyNode.findByPk(subtopicId);
    expect(sub!.grades).toEqual([]);
    await expect(
      sequelize.query(`UPDATE taxonomy_nodes SET grades = '{9,13}' WHERE id = :id`, {
        replacements: { id: subtopicId },
      }),
    ).rejects.toThrow(/taxonomy_grades_values_check/);
    await sub!.update({ grades: [9, 10] });
    await sub!.reload();
    expect(sub!.grades).toEqual([9, 10]);
  });
});
