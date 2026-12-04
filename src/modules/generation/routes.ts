import { Router } from 'express';
import { docRoute } from '../../config/openapi';
import { authenticate } from '../../middlewares/auth';
import { rateLimit } from '../../middlewares/rateLimit';
import { requirePermission } from '../../middlewares/requirePermission';
import { validate } from '../../middlewares/validate';
import * as c from './controller';
import {
  AiUsageQuery,
  AiUsageReportDto,
  GenerationJobDto,
  JobIdParams,
  PlanBody,
  PlanResultDto,
} from './schemas';
import { AiSettingsPatch, AiSettingsSchema } from './settings';

// Spec §6.8: 10 requests / minute / user on the generation endpoints that can start work.
// Applied only to the POST routes (plan, create job, cancel). The GET routes (job status, SSE)
// are not limited on purpose: they start no AI work and cost nothing, and the FE polls
// GET /jobs/:id repeatedly as the SSE fallback, which would quickly use up 10/min.
const generationRate = rateLimit({ name: 'ai.generation', windowSec: 60, max: 10, by: 'user' });

// =============================================================== /generation
// Every /generation route needs a logged-in user with the `ai.generate` permission. Finer rules
// live in the service: seed jobs need `ai.seed`; cancel needs owner or admin.
export const generationRouter = Router();
generationRouter.use(authenticate, requirePermission('ai.generate'));

generationRouter.post('/plan', generationRate, validate({ body: PlanBody }), c.plan);
docRoute({
  method: 'post',
  path: '/generation/plan',
  tag: 'AI generation',
  errors: [402, 403, 404, 409, 429],
  summary: 'Dry run: would this request use the bank, attach to a running job, or generate?',
  description:
    'Spec §6.4. Nothing is created and no AI call is made. 402 BUDGET_EXCEEDED = platform budget used up; ' +
    "429 RATE_LIMITED with details.reason 'teacher_quota' | 'concurrency' | 'rate_limit'.",
  body: PlanBody,
  response: PlanResultDto,
});

generationRouter.post('/jobs', generationRate, validate({ body: PlanBody }), c.createJob);
docRoute({
  method: 'post',
  path: '/generation/jobs',
  tag: 'AI generation',
  successStatus: 201,
  errors: [402, 403, 404, 409, 429],
  summary: 'Request questions: use the bank, attach to the running job, or start one job for the shortfall',
  description:
    'Returns 201 when a new job starts (action "generating"), else 200 (use_bank / attach). ' +
    'Follow progress with GET /generation/jobs/{id}/events (SSE) or poll GET /generation/jobs/{id}.',
  body: PlanBody,
  response: PlanResultDto,
});

generationRouter.get('/jobs/:id', validate({ params: JobIdParams }), c.getJob);
docRoute({
  method: 'get',
  path: '/generation/jobs/:id',
  tag: 'AI generation',
  errors: [403, 404],
  summary: 'Job status and counters (polling fallback for the SSE stream)',
  params: JobIdParams,
  response: GenerationJobDto,
});

generationRouter.get('/jobs/:id/events', validate({ params: JobIdParams }), c.jobEvents);
docRoute({
  method: 'get',
  path: '/generation/jobs/:id/events',
  tag: 'AI generation',
  errors: [403, 404],
  summary: 'Server-Sent Events: `progress` (GenerationJob JSON) on every change, `end` when finished',
  description:
    'text/event-stream, heartbeat comment every 15 s. Documented response = one `progress` payload. ' +
    'While a streaming provider (Ollama) writes a batch, `writing` events ({ batch, want, tokens, elapsedMs }) ' +
    'arrive about every 10 s; they are not saved and the next `progress` replaces them.',
  params: JobIdParams,
  response: GenerationJobDto,
});

generationRouter.post('/jobs/:id/cancel', generationRate, validate({ params: JobIdParams }), c.cancelJob);
docRoute({
  method: 'post',
  path: '/generation/jobs/:id/cancel',
  tag: 'AI generation',
  errors: [403, 404, 409, 429],
  summary: 'Cancel a queued, running or paused job (owner or admin). Questions already saved are kept.',
  params: JobIdParams,
  response: GenerationJobDto,
});

// =============================================================== /admin/ai-usage
// admin.ai_usage_all (admins: everyone) or admin.ai_usage_own (teachers: themselves): checked in the service.
export const adminAiUsageRouter = Router();
adminAiUsageRouter.use(authenticate);
adminAiUsageRouter.get('/', validate({ query: AiUsageQuery }), c.aiUsage);
docRoute({
  method: 'get',
  path: '/admin/ai-usage',
  tag: 'Admin: AI',
  errors: [403],
  summary: 'AI spend by day / model / purpose / user, acceptance and verification-mismatch rates (US-2.6)',
  query: AiUsageQuery,
  response: AiUsageReportDto,
});

// =============================================================== /admin/settings
// Read and change AI settings: `admin.settings` permission only.
export const adminSettingsRouter = Router();
adminSettingsRouter.use(authenticate, requirePermission('admin.settings'));
adminSettingsRouter.get('/', c.getSettings);
docRoute({
  method: 'get',
  path: '/admin/settings',
  tag: 'Admin: AI',
  errors: [403],
  summary: 'Effective AI settings (budgets, quotas, pool sizes, thresholds, banned phrases)',
  response: AiSettingsSchema,
});
adminSettingsRouter.put('/', validate({ body: AiSettingsPatch }), c.updateSettings);
docRoute({
  method: 'put',
  path: '/admin/settings',
  tag: 'Admin: AI',
  errors: [403],
  summary: 'Change AI settings (any subset). Takes effect within 60 s; audited (US-10.1).',
  body: AiSettingsPatch,
  response: AiSettingsSchema,
});
