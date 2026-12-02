import express from 'express';
import request from 'supertest';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { createApp } from '../../src/app';
import { errorHandler } from '../../src/middlewares/errorHandler';
import { requirePermission } from '../../src/middlewares/requirePermission';
import { validate } from '../../src/middlewares/validate';
import { entitlementRequired, notFound } from '../../src/shared/errors';
import { sendSuccess } from '../../src/shared/response';

// No DB and no Redis in unit tests: these requests are all answered before any query runs.
const app = createApp();

describe('HTTP envelope and error handling', () => {
  it('unknown route → 404 NOT_FOUND envelope', async () => {
    const res = await request(app).get('/api/v1/nope');
    expect(res.status).toBe(404);
    expect(res.body).toMatchObject({ status: false, statusCode: 404, code: 'NOT_FOUND' });
    expect(res.headers['x-request-id']).toBeTruthy();
  });

  it('invalid body → 400 VALIDATION_FAILED with field details', async () => {
    const res = await request(app).post('/api/v1/auth/login').send({ email: 'not-an-email' });
    expect(res.status).toBe(400);
    expect(res.body.code).toBe('VALIDATION_FAILED');
    expect(res.body.details.map((d: { path: string }) => d.path)).toEqual(
      expect.arrayContaining(['email', 'password']),
    );
  });

  it('malformed JSON → 400 VALIDATION_FAILED', async () => {
    const res = await request(app)
      .post('/api/v1/auth/login')
      .set('content-type', 'application/json')
      .send('{"email":');
    expect(res.status).toBe(400);
    expect(res.body.code).toBe('VALIDATION_FAILED');
  });

  it('no session → 401 UNAUTHENTICATED', async () => {
    const res = await request(app).get('/api/v1/auth/me');
    expect(res.status).toBe(401);
    expect(res.body).toMatchObject({ status: false, code: 'UNAUTHENTICATED' });
  });

  it('forged token → 401 UNAUTHENTICATED', async () => {
    const res = await request(app).get('/api/v1/admin/users').set('x-access-token', 'abc.def.ghi');
    expect(res.status).toBe(401);
  });

  it('serves the OpenAPI document with the auth routes', async () => {
    const res = await request(app).get('/api/v1/docs.json');
    expect(res.status).toBe(200);
    expect(res.body.openapi).toBe('3.1.0');
    expect(Object.keys(res.body.paths)).toEqual(
      expect.arrayContaining([
        '/api/v1/auth/login',
        '/api/v1/auth/me',
        '/api/v1/admin/users',
        '/api/v1/admin/users/{id}',
        '/api/v1/taxonomy/tree',
        '/api/v1/taxonomy/search',
        '/api/v1/taxonomy/nodes',
        '/api/v1/taxonomy/nodes/{id}',
        '/api/v1/questions',
        '/api/v1/questions/{id}',
        '/api/v1/questions/{id}/review',
        '/api/v1/questions/review/bulk',
        '/api/v1/questions/{id}/reports',
        '/api/v1/questions/reports/{id}',
        '/api/v1/review-queue',
        '/api/v1/buckets/{subtopicId}/health',
        '/api/v1/admin/audit-log',
        // AI generation + admin AI endpoints (AI-plan S2): must be documented in the OpenAPI spec
        // so the FE team can see and call them.
        '/api/v1/generation/plan',
        '/api/v1/generation/jobs',
        '/api/v1/generation/jobs/{id}',
        '/api/v1/generation/jobs/{id}/events',
        '/api/v1/generation/jobs/{id}/cancel',
        '/api/v1/admin/ai-usage',
        '/api/v1/admin/settings',
      ]),
    );
  });

  it('sets security headers and CORS for the FE origin only', async () => {
    const ok = await request(app).get('/api/v1/nope').set('Origin', 'http://localhost:3000');
    expect(ok.headers['access-control-allow-origin']).toBe('http://localhost:3000');
    expect(ok.headers['access-control-allow-credentials']).toBe('true');
    expect(ok.headers['x-content-type-options']).toBe('nosniff');
    const evil = await request(app).get('/api/v1/nope').set('Origin', 'https://evil.example');
    expect(evil.headers['access-control-allow-origin']).toBeUndefined();
  });
});

describe('middlewares in isolation', () => {
  const mini = express();
  mini.use(express.json());
  mini.use((req, _res, next) => {
    const role = req.header('x-test-role');
    if (role) req.user = { id: 'u1', tenantId: 't1', role: role as never, email: null, fullName: 'T' };
    next();
  });
  mini.post('/v', validate({ body: z.object({ n: z.coerce.number().int().min(1) }) }), (req, res) =>
    sendSuccess(res, 200, 'ok', { n: req.body.n, type: typeof req.body.n }),
  );
  mini.get('/admin', requirePermission('users.manage'), (_req, res) => sendSuccess(res, 200, 'ok', null));
  mini.get('/402', () => {
    throw entitlementRequired('practice.enabled', ['practice_monthly']);
  });
  mini.get('/async404', async () => {
    await Promise.resolve();
    throw notFound('Gone');
  });
  mini.use(errorHandler);

  it('validate coerces and replaces the body', async () => {
    const res = await request(mini).post('/v').send({ n: '5' });
    expect(res.body).toEqual({
      status: true,
      statusCode: 200,
      message: 'ok',
      payload: { n: 5, type: 'number' },
    });
  });

  it('requirePermission: 401 anonymous, 403 wrong role, 200 right role', async () => {
    expect((await request(mini).get('/admin')).status).toBe(401);
    const forbidden = await request(mini).get('/admin').set('x-test-role', 'teacher');
    expect(forbidden.status).toBe(403);
    expect(forbidden.body.code).toBe('FORBIDDEN');
    expect((await request(mini).get('/admin').set('x-test-role', 'super_admin')).status).toBe(200);
  });

  it('402 ENTITLEMENT_REQUIRED carries key and upgrade plans (spec §12.1)', async () => {
    const res = await request(mini).get('/402');
    expect(res.status).toBe(402);
    expect(res.body).toMatchObject({
      code: 'ENTITLEMENT_REQUIRED',
      details: { key: 'practice.enabled', upgradePlanCodes: ['practice_monthly'] },
    });
  });

  it('async errors reach the error handler (Express 5)', async () => {
    const res = await request(mini).get('/async404');
    expect(res.status).toBe(404);
    expect(res.body.message).toBe('Gone');
  });
});
