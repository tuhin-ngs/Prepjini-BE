// HTTP layer for /generation and /admin/ai-usage, /admin/settings: read req, call service, send
// envelope. No logic here, except the SSE stream plumbing.
import type { Request, Response } from 'express';
import { redis } from '../../config/redis';
import { ctxFromReq } from '../../shared/ctx';
import { sendSuccess } from '../../shared/response';
import { jobChannel } from './events';
import type { AiUsageQuery, GenerationJobDto, PlanBody } from './schemas';
import * as service from './service';
import type { AiSettingsPatch } from './settings';

const idOf = (req: Request) => String(req.params.id);

export const plan = async (req: Request, res: Response) =>
  sendSuccess(
    res,
    200,
    'Generation plan',
    await service.planGeneration(ctxFromReq(req), req.body as PlanBody, { dryRun: true }),
  );

export const createJob = async (req: Request, res: Response) => {
  const result = await service.planGeneration(ctxFromReq(req), req.body as PlanBody, { dryRun: false });
  return sendSuccess(res, result.action === 'generating' ? 201 : 200, 'Generation request', result);
};

export const getJob = async (req: Request, res: Response) =>
  sendSuccess(res, 200, 'Generation job', await service.getJob(ctxFromReq(req), idOf(req)));

export const cancelJob = async (req: Request, res: Response) =>
  sendSuccess(res, 200, 'Generation job cancelled', await service.cancelJob(ctxFromReq(req), idOf(req)));

const HEARTBEAT_MS = 15_000;

/**
 * GET /generation/jobs/:id/events: Server-Sent Events. Sends the current snapshot, then every
 * progress update from Redis pub/sub, a heartbeat comment every 15 s, and closes after a final
 * `end` event when the job finishes. The FE falls back to polling GET /jobs/:id.
 */
export const jobEvents = async (req: Request, res: Response) => {
  const job = await service.getJob(ctxFromReq(req), idOf(req)); // 404 before the stream opens
  res.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache, no-transform', // no-transform also stops the compression middleware
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no',
  });
  const send = (event: string, data: unknown) =>
    res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
  send('progress', job);
  if (service.isTerminal(job.status)) {
    send('end', job);
    return res.end();
  }

  const sub = redis.duplicate();
  let closed = false;
  const heartbeat = setInterval(() => res.write(': heartbeat\n\n'), HEARTBEAT_MS);
  const close = () => {
    if (closed) return;
    closed = true;
    clearInterval(heartbeat);
    sub.disconnect();
    res.end();
  };
  req.on('close', close);
  sub.on('message', (_channel: string, message: string) => {
    const dto = JSON.parse(message) as GenerationJobDto;
    send('progress', dto);
    if (service.isTerminal(dto.status)) {
      send('end', dto);
      close();
    }
  });
  await sub.subscribe(jobChannel(job.id));
  // the job may have finished between the snapshot and the subscription
  const latest = await service.getJob(ctxFromReq(req), job.id);
  if (service.isTerminal(latest.status)) {
    send('progress', latest);
    send('end', latest);
    close();
  }
};

export const aiUsage = async (req: Request, res: Response) =>
  sendSuccess(
    res,
    200,
    'AI usage',
    await service.getAiUsage(ctxFromReq(req), req.query as unknown as AiUsageQuery),
  );

export const getSettings = async (_req: Request, res: Response) =>
  sendSuccess(res, 200, 'AI settings', await service.getAiSettings());

export const updateSettings = async (req: Request, res: Response) =>
  sendSuccess(
    res,
    200,
    'AI settings saved',
    await service.updateAiSettings(ctxFromReq(req), req.body as AiSettingsPatch),
  );
