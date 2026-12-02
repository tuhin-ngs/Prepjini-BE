/**
 * S2: GET /admin/audit-log against real Postgres + Redis.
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

const { Tenant, User, AuditLog } = models;
const app = createApp();
const PASSWORD = 'Passw0rd!123';
const URL = '/api/v1/admin/audit-log';

type Agent = ReturnType<typeof request.agent>;
let platformAdmin: Agent;
let contentAdmin: Agent;
let schoolAdmin: Agent;
let platformId: string;
let schoolId: string;
let platformAdminId: string;
const entityA = '018f0000-0000-7000-8000-00000000000a';

const login = async (email: string) => {
  const agent = request.agent(app);
  const res = await agent.post('/api/v1/auth/login').send({ email, password: PASSWORD });
  expect(res.status).toBe(200);
  return agent;
};
const makeUser = async (tenantId: string, email: string, role: 'super_admin' | 'content_admin') =>
  User.create({
    tenantId,
    email,
    fullName: email.split('@')[0]!,
    role,
    passwordHash: await bcrypt.hash(PASSWORD, 4),
  });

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

  platformId = (await Tenant.create({ name: 'Prepjini', slug: 'prepjini', isPlatform: true })).id;
  schoolId = (await Tenant.create({ name: 'School', slug: 'school' })).id;
  platformAdminId = (await makeUser(platformId, 'root@test.local', 'super_admin')).id;
  await makeUser(platformId, 'cadmin@test.local', 'content_admin');
  const schoolAdminId = (await makeUser(schoolId, 'head@test.local', 'super_admin')).id;

  await AuditLog.bulkCreate([
    {
      tenantId: platformId,
      actorId: platformAdminId,
      action: 'question.approve',
      entityType: 'question',
      entityId: entityA,
      before: { status: 'needs_review' },
      after: { status: 'published' },
      ip: '127.0.0.1',
    },
    {
      tenantId: platformId,
      actorId: platformAdminId,
      action: 'question.retire',
      entityType: 'question',
      entityId: entityA,
      before: null,
      after: null,
      ip: null,
    },
    {
      tenantId: platformId,
      actorId: platformAdminId,
      action: 'taxonomy.create',
      entityType: 'taxonomy_node',
      entityId: null,
      before: null,
      after: null,
      ip: null,
    },
    {
      tenantId: schoolId,
      actorId: schoolAdminId,
      action: 'user.create',
      entityType: 'user',
      entityId: null,
      before: null,
      after: null,
      ip: null,
    },
    {
      tenantId: null,
      actorId: null,
      action: 'question.verification',
      entityType: 'question',
      entityId: entityA,
      before: null,
      after: null,
      ip: null,
    },
  ]);

  platformAdmin = await login('root@test.local');
  contentAdmin = await login('cadmin@test.local');
  schoolAdmin = await login('head@test.local');
});

afterAll(async () => {
  await closeQueues();
  await closeRedis();
  await closeDb();
});

const actions = (res: request.Response) => res.body.payload.items.map((i: { action: string }) => i.action);

describe('GET /admin/audit-log', () => {
  it('platform super admin sees every tenant and system rows, newest first, with actor names', async () => {
    const res = await platformAdmin.get(`${URL}?limit=100`);
    expect(res.status).toBe(200);
    // login itself is not audited; these are the seeded rows (newest first)
    expect(actions(res)).toEqual([
      'question.verification',
      'user.create',
      'taxonomy.create',
      'question.retire',
      'question.approve',
    ]);
    const approve = res.body.payload.items.find((i: { action: string }) => i.action === 'question.approve');
    expect(approve).toMatchObject({
      actorId: platformAdminId,
      actorName: 'root',
      entityId: entityA,
      before: { status: 'needs_review' },
      after: { status: 'published' },
      ip: '127.0.0.1',
    });
    expect(res.body.payload.items[0]).toMatchObject({ tenantId: null, actorName: null });
  });

  it('a school super admin sees only their own tenant', async () => {
    const res = await schoolAdmin.get(`${URL}?limit=100`);
    expect(actions(res)).toEqual(['user.create']);
    expect((await schoolAdmin.get(`${URL}?tenantId=${platformId}`)).status).toBe(403);
  });

  it('platform admin can narrow to one tenant', async () => {
    expect(actions(await platformAdmin.get(`${URL}?tenantId=${schoolId}`))).toEqual(['user.create']);
  });

  it('filters: exact action, action prefix, entity, actor, date range', async () => {
    expect(actions(await platformAdmin.get(`${URL}?action=question.approve`))).toEqual(['question.approve']);
    expect(actions(await platformAdmin.get(`${URL}?action=question.`))).toEqual([
      'question.verification',
      'question.retire',
      'question.approve',
    ]);
    expect(actions(await platformAdmin.get(`${URL}?entityType=question&entityId=${entityA}`))).toHaveLength(
      3,
    );
    expect(actions(await platformAdmin.get(`${URL}?actorId=${platformAdminId}`))).toHaveLength(3);
    const future = new Date(Date.now() + 3600_000).toISOString();
    expect(actions(await platformAdmin.get(`${URL}?from=${encodeURIComponent(future)}`))).toEqual([]);
  });

  it('cursor pagination walks every row once', async () => {
    const first = await platformAdmin.get(`${URL}?limit=2`);
    expect(first.body.payload.items).toHaveLength(2);
    const seen = [...first.body.payload.items];
    let cursor = first.body.payload.nextCursor;
    while (cursor) {
      const next = await platformAdmin.get(`${URL}?limit=2&cursor=${cursor}`);
      seen.push(...next.body.payload.items);
      cursor = next.body.payload.nextCursor;
    }
    expect(new Set(seen.map((i: { id: string }) => i.id)).size).toBe(5);
  });

  it('content admins (no admin.audit_log) get 403; anonymous 401; bad filter 400', async () => {
    expect((await contentAdmin.get(URL)).status).toBe(403);
    expect((await request(app).get(URL)).status).toBe(401);
    expect((await platformAdmin.get(`${URL}?actorId=not-a-uuid`)).status).toBe(400);
  });
});
