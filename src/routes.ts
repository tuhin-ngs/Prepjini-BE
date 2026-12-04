import { Router } from 'express';
import { z } from './shared/zod';
import { docRoute } from './config/openapi';
import { pingDb } from './db';
import { pingRedis } from './config/redis';
import { sendSuccess } from './shared/response';
import { adminUsersRouter, authRouter } from './modules/identity/routes';
import { taxonomyRouter } from './modules/taxonomy/routes';
import { adminAuditLogRouter } from './modules/admin/routes';
import { bucketsRouter, questionsRouter, reviewQueueRouter } from './modules/questionbank/routes';
import { adminAiUsageRouter, adminSettingsRouter, generationRouter } from './modules/generation/routes';
import { papersRouter } from './modules/papers/routes';
import { questionRequestsRouter } from './modules/requests/routes';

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
apiRouter.use('/admin/audit-log', adminAuditLogRouter);
apiRouter.use('/taxonomy', taxonomyRouter);
apiRouter.use('/questions', questionsRouter);
apiRouter.use('/review-queue', reviewQueueRouter);
apiRouter.use('/buckets', bucketsRouter);
apiRouter.use('/generation', generationRouter);
apiRouter.use('/admin/ai-usage', adminAiUsageRouter);
apiRouter.use('/admin/settings', adminSettingsRouter);
apiRouter.use('/papers', papersRouter);
apiRouter.use('/question-requests', questionRequestsRouter);
