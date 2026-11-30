import { Router } from 'express';
import { z } from './shared/zod';
import { docRoute } from './config/openapi';
import { pingDb } from './db';
import { pingRedis } from './config/redis';
import { sendSuccess } from './shared/response';
import { adminUsersRouter, authRouter } from './modules/identity/routes';

/** Everything under /api/v1. Each module exports its routers; mount them here. */
export const apiRouter = Router();

// ---- health (no auth): used by load balancers and by you to check DB + Redis ----
const Health = z.object({ db: z.boolean(), redis: z.boolean(), uptimeSec: z.number() });
apiRouter.get('/health', async (_req, res) => {
  const [db, redisOk] = await Promise.all([pingDb(), pingRedis()]);
  const healthy = db && redisOk;
  return sendSuccess(res, healthy ? 200 : 503, healthy ? 'OK' : 'Degraded', {
    db,
    redis: redisOk,
    uptimeSec: Math.round(process.uptime()),
  });
});
docRoute({
  method: 'get',
  path: '/health',
  tag: 'System',
  auth: false,
  summary: 'DB + Redis health',
  response: Health,
});

// ---- modules ----
apiRouter.use('/auth', authRouter);
apiRouter.use('/admin/users', adminUsersRouter);
// S1: apiRouter.use('/taxonomy', taxonomyRouter); apiRouter.use('/questions', questionsRouter); ...
// AI dev: apiRouter.use('/generation', generationRouter);
