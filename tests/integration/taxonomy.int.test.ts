/**
 * S1 part A: taxonomy API against real Postgres + Redis (see s0.int.test.ts for setup notes).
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
import { getSubtopicContext } from '../../src/modules/taxonomy/service';

const { Tenant, User, TaxonomyNode, AuditLog } = models;
const app = createApp();
const PASSWORD = 'Passw0rd!123';
const API = '/api/v1/taxonomy';

type Agent = ReturnType<typeof request.agent>;
let admin: Agent;
let teacher: Agent;
let schoolAdmin: Agent;

const makeUser = async (tenantId: string, email: string, role: 'content_admin' | 'teacher') =>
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

/** POST a node as the platform content admin and return its payload. */
const create = async (body: Record<string, unknown>) => {
  const res = await admin.post(`${API}/nodes`).send(body);
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  return res.body.payload as { id: string; path: string; level: string; grades: number[] };
};
const nodeRow = async (id: string) => (await TaxonomyNode.findByPk(id))!;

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
  await makeUser(platform.id, 'cadmin@test.local', 'content_admin');
  await makeUser(platform.id, 'teacher@test.local', 'teacher');
  await makeUser(school.id, 'school-cadmin@test.local', 'content_admin');
  admin = await loginAgent('cadmin@test.local');
  teacher = await loginAgent('teacher@test.local');
  schoolAdmin = await loginAgent('school-cadmin@test.local');
});

afterAll(async () => {
  await closeQueues();
  await closeRedis();
  await closeDb();
});

describe('create: levels and grade rules', () => {
  let maths: { id: string };
  let trig: { id: string };

  it('builds subject → chapter → topic → subtopic with inherited grades', async () => {
    maths = await create({ parentId: null, name: 'Maths', boards: ['CBSE'], languages: ['en', 'hi'] });
    trig = await create({ parentId: maths.id, name: 'Trigonometry', grades: [10, 9, 10] });
    const heights = await create({ parentId: trig.id, name: 'Heights and distances' });
    const elevation = await create({ parentId: heights.id, name: 'Angle of elevation' });

    expect(trig).toMatchObject({ level: 'chapter', path: 'maths.trigonometry', grades: [9, 10] });
    expect(heights).toMatchObject({ level: 'topic', grades: [9, 10] });
    expect(elevation).toMatchObject({
      level: 'subtopic',
      path: 'maths.trigonometry.heights_and_distances.angle_of_elevation',
      grades: [9, 10],
    });
    expect((await nodeRow(maths.id)).grades).toEqual([9, 10]); // subject = union of chapters
    expect((await nodeRow(elevation.id)).boards).toEqual(['CBSE']); // tags default to the parent's

    await create({ parentId: maths.id, name: 'Algebra', grades: [8] });
    expect((await nodeRow(maths.id)).grades).toEqual([8, 9, 10]);
  });

  it('rejects a chapter without grades, and grades on other levels', async () => {
    const noGrades = await admin.post(`${API}/nodes`).send({ parentId: maths.id, name: 'Geometry' });
    expect(noGrades.status).toBe(400);
    const onTopic = await admin.post(`${API}/nodes`).send({ parentId: trig.id, name: 'X', grades: [9] });
    expect(onTopic.status).toBe(400);
    const onSubject = await admin.post(`${API}/nodes`).send({ parentId: null, name: 'Y', grades: [9] });
    expect(onSubject.status).toBe(400);
  });

  it('rejects children of a subtopic', async () => {
    const sub = await TaxonomyNode.findOne({ where: { level: 'subtopic' } });
    const res = await admin.post(`${API}/nodes`).send({ parentId: sub!.id, name: 'Too deep' });
    expect(res.status).toBe(400);
  });

  it('sibling names are unique, case-insensitive → 409', async () => {
    const res = await admin
      .post(`${API}/nodes`)
      .send({ parentId: maths.id, name: 'TRIGONOMETRY', grades: [9] });
    expect(res.status).toBe(409);
    expect(res.body.details).toMatchObject({ field: 'name' });
  });
});

describe('permissions', () => {
  it('teacher can read but not write', async () => {
    expect((await teacher.get(`${API}/tree`)).status).toBe(200);
    expect((await teacher.post(`${API}/nodes`).send({ parentId: null, name: 'Science' })).status).toBe(403);
    expect((await teacher.get(`${API}/tree?includeArchived=true`)).status).toBe(403);
  });

  it("another tenant's content admin cannot edit the shared syllabus", async () => {
    const res = await schoolAdmin.post(`${API}/nodes`).send({ parentId: null, name: 'Science' });
    expect(res.status).toBe(403);
  });

  it('anonymous → 401', async () => {
    expect((await request(app).get(`${API}/tree`)).status).toBe(401);
  });
});

describe('tree, search, node', () => {
  it('tree is ordered, filterable, and refreshed after a write (cache invalidation)', async () => {
    const first = await teacher.get(`${API}/tree`);
    expect(first.body.payload.nodes[0].name).toBe('Maths');

    const g10 = await teacher.get(`${API}/tree?grade=10`);
    expect(g10.body.payload.nodes.map((x: { name: string }) => x.name)).toEqual([
      'Maths',
      'Trigonometry',
      'Heights and distances',
      'Angle of elevation',
    ]);
    expect((await teacher.get(`${API}/tree?grade=3`)).body.payload.nodes).toEqual([]);

    await create({ parentId: null, name: 'English', languages: ['en'] });
    const after = await teacher.get(`${API}/tree`);
    expect(after.body.payload.nodes.map((x: { name: string }) => x.name)).toContain('English');
  });

  it('search returns hits with their full path', async () => {
    const res = await teacher.get(`${API}/search?q=elevation&level=subtopic`);
    expect(res.status).toBe(200);
    expect(res.body.payload.items[0]).toMatchObject({
      name: 'Angle of elevation',
      pathLabel: 'Maths › Trigonometry › Heights and distances › Angle of elevation',
    });
  });

  it('translations: set on create, edited/removed on update, returned in tree and searchable', async () => {
    const sub = await TaxonomyNode.findOne({ where: { name: 'Angle of elevation' } });
    let res = await admin.patch(`${API}/nodes/${sub!.id}`).send({ translations: { hi: 'उन्नयन कोण' } });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.payload.translations).toEqual({ hi: 'उन्नयन कोण' });

    const tree = await teacher.get(`${API}/tree`);
    expect(tree.body.payload.nodes.find((n: { id: string }) => n.id === sub!.id).translations).toEqual({
      hi: 'उन्नयन कोण',
    });

    const hit = await teacher.get(`${API}/search?q=${encodeURIComponent('उन्नयन')}`);
    expect(hit.body.payload.items.map((n: { id: string }) => n.id)).toContain(sub!.id);

    res = await admin.patch(`${API}/nodes/${sub!.id}`).send({ translations: { hi: null } });
    expect(res.body.payload.translations).toEqual({});

    // unsupported locale → 400
    expect((await admin.patch(`${API}/nodes/${sub!.id}`).send({ translations: { xx: 'a' } })).status).toBe(400);
  });

  it('GET /nodes/:id returns the breadcrumb', async () => {
    const sub = await TaxonomyNode.findOne({ where: { name: 'Angle of elevation' } });
    const res = await teacher.get(`${API}/nodes/${sub!.id}`);
    expect(res.body.payload.breadcrumb.map((c: { level: string }) => c.level)).toEqual([
      'subject',
      'chapter',
      'topic',
      'subtopic',
    ]);
  });
});

describe('update: rename, move, grades, reorder, archive', () => {
  const find = async (name: string) => (await TaxonomyNode.findOne({ where: { name } }))!;

  it('rename rewrites the path of the whole subtree', async () => {
    const topic = await find('Heights and distances');
    const res = await admin.patch(`${API}/nodes/${topic.id}`).send({ name: 'Heights & distances' });
    expect(res.status).toBe(200);
    expect(res.body.payload.path).toBe('maths.trigonometry.heights_distances');
    expect((await find('Angle of elevation')).path).toBe(
      'maths.trigonometry.heights_distances.angle_of_elevation',
    );
  });

  it("changing a chapter's grades copies them down and recomputes the subject", async () => {
    const trig = await find('Trigonometry');
    await admin
      .patch(`${API}/nodes/${trig.id}`)
      .send({ grades: [11, 10] })
      .expect(200);
    expect((await find('Angle of elevation')).grades).toEqual([10, 11]);
    expect((await find('Maths')).grades).toEqual([8, 10, 11]);
  });

  it('grades on a topic are rejected', async () => {
    const topic = await find('Heights & distances');
    expect((await admin.patch(`${API}/nodes/${topic.id}`).send({ grades: [9] })).status).toBe(400);
  });

  it("moving a topic to another chapter takes that chapter's grades and rewrites paths", async () => {
    const topic = await find('Heights & distances');
    const algebra = await find('Algebra');
    const res = await admin.patch(`${API}/nodes/${topic.id}`).send({ parentId: algebra.id });
    expect(res.status).toBe(200);
    expect(res.body.payload.path).toBe('maths.algebra.heights_distances');
    const sub = await find('Angle of elevation');
    expect(sub.path).toBe('maths.algebra.heights_distances.angle_of_elevation');
    expect(sub.grades).toEqual([8]);
  });

  it('a topic cannot move under a subject (wrong level)', async () => {
    const topic = await find('Heights & distances');
    const maths = await find('Maths');
    expect((await admin.patch(`${API}/nodes/${topic.id}`).send({ parentId: maths.id })).status).toBe(400);
  });

  it('moving a chapter to another subject recomputes both subjects', async () => {
    const trig = await find('Trigonometry');
    const english = await find('English');
    await admin.patch(`${API}/nodes/${trig.id}`).send({ parentId: english.id }).expect(200);
    expect((await find('Maths')).grades).toEqual([8]);
    expect((await find('English')).grades).toEqual([10, 11]);
    // move it back for the next tests
    await admin
      .patch(`${API}/nodes/${trig.id}`)
      .send({ parentId: (await find('Maths')).id })
      .expect(200);
    expect((await find('Maths')).grades).toEqual([8, 10, 11]);
  });

  it('reorder places the node and renumbers siblings', async () => {
    const trig = await find('Trigonometry');
    await admin.patch(`${API}/nodes/${trig.id}`).send({ sortOrder: 0 }).expect(200);
    const tree = await teacher.get(`${API}/tree?subject=${(await find('Maths')).id}`);
    const chapters = tree.body.payload.nodes.filter((x: { level: string }) => x.level === 'chapter');
    expect(chapters.map((x: { name: string }) => x.name)).toEqual(['Trigonometry', 'Algebra']);
  });

  it('archive hides the subtree and updates the subject; restore brings it back', async () => {
    const algebra = await find('Algebra');
    await admin.patch(`${API}/nodes/${algebra.id}`).send({ status: 'archived' }).expect(200);
    expect((await find('Angle of elevation')).status).toBe('archived');
    expect((await find('Maths')).grades).toEqual([10, 11]);

    const names = (await teacher.get(`${API}/tree`)).body.payload.nodes.map((x: { name: string }) => x.name);
    expect(names).not.toContain('Algebra');
    expect(names).not.toContain('Angle of elevation');
    expect((await teacher.get(`${API}/search?q=elevation`)).body.payload.items).toEqual([]);
    expect((await teacher.get(`${API}/nodes/${algebra.id}`)).status).toBe(404);
    expect((await admin.get(`${API}/nodes/${algebra.id}`)).status).toBe(200);

    // editing an archived node needs a restore first
    expect((await admin.patch(`${API}/nodes/${algebra.id}`).send({ description: 'x' })).status).toBe(409);

    await admin.patch(`${API}/nodes/${algebra.id}`).send({ status: 'active' }).expect(200);
    expect((await find('Angle of elevation')).status).toBe('active');
    expect((await find('Maths')).grades).toEqual([8, 10, 11]);
  });

  it('every change is audited', async () => {
    const actions = (await AuditLog.findAll({ where: { entityType: 'taxonomy_node' } })).map((a) => a.action);
    expect(actions).toEqual(
      expect.arrayContaining([
        'taxonomy.create',
        'taxonomy.rename',
        'taxonomy.grades',
        'taxonomy.move',
        'taxonomy.reorder',
        'taxonomy.archive',
        'taxonomy.restore',
      ]),
    );
  });
});

describe('exported service for the AI dev', () => {
  it('getSubtopicContext returns names, grades and tags', async () => {
    const sub = (await TaxonomyNode.findOne({ where: { name: 'Angle of elevation' } }))!;
    const ctx = await getSubtopicContext(sub.id);
    expect(ctx).toMatchObject({
      subject: 'Maths',
      chapter: 'Algebra',
      topic: 'Heights & distances',
      subtopic: 'Angle of elevation',
      grades: [8],
      boards: ['CBSE'],
      languages: ['en', 'hi'],
      status: 'active',
    });
  });
});
