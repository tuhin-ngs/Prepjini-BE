// HTTP layer for /generation and /admin/ai-usage, /admin/settings: read req, call service, send
// envelope. No logic here, except the SSE stream plumbing.
import type { Request, Response } from 'express';
import { redis } from '../../config/redis';
import { ctxFromReq } from '../../shared/ctx';
import { sendSuccess } from '../../shared/response';
import { jobChannel, liveChannel, type JobWritingTick } from './events';
import type { AiUsageQuery, GenerationJobDto, PlanBody } from './schemas';
import * as service from './service';
import type { AiSettingsPatch } from './settings';

/** The :id route param as a string (already validated as a job id by the route). */
const idOf = (req: Request) => String(req.params.id);

/** POST /generation/plan: dry run of planGeneration (nothing created, no AI call). Always 200. */
export const plan = async (req: Request, res: Response) =>
  sendSuccess(
    res,
    200,
    'Generation plan',
    await service.planGeneration(ctxFromReq(req), req.body as PlanBody, { dryRun: true }),
  );

/** POST /generation/jobs: 201 when a new job was started ('generating'), else 200 (use_bank / attach). */
export const createJob = async (req: Request, res: Response) => {
  const result = await service.planGeneration(ctxFromReq(req), req.body as PlanBody, { dryRun: false });
  return sendSuccess(res, result.action === 'generating' ? 201 : 200, 'Generation request', result);
};

/** GET /generation/jobs/:id: current job state (polling fallback for the SSE stream). */
export const getJob = async (req: Request, res: Response) =>
  sendSuccess(res, 200, 'Generation job', await service.getJob(ctxFromReq(req), idOf(req)));

/** POST /generation/jobs/:id/cancel: returns the cancelled job. */
export const cancelJob = async (req: Request, res: Response) =>
  sendSuccess(res, 200, 'Generation job cancelled', await service.cancelJob(ctxFromReq(req), idOf(req)));

/**
 * How often an SSE comment line is sent while nothing else happens. Keeps proxies / load
 * balancers from closing an idle connection, and lets the server notice a dead client.
 */
const HEARTBEAT_MS = 15_000;

/**
 * GET /generation/jobs/:id/events: Server-Sent Events. Sends the current snapshot, then every
 * progress update from Redis pub/sub, a heartbeat comment every 15 s, and closes after a final
 * `end` event when the job finishes. The FE falls back to polling GET /jobs/:id.
 *
 * Lifecycle:
 *  1. Load the job first, so a missing job is a normal JSON 404 (before any stream headers).
 *  2. Write SSE headers. `no-transform` stops the compression middleware (gzip would buffer the
 *     events); X-Accel-Buffering: no does the same for an nginx proxy.
 *  3. Send the current snapshot as the first `progress` event. Already finished → `end`, close.
 *  4. Subscribe on a DUPLICATED Redis connection: a connection in subscribe mode cannot run
 *     normal commands, so the shared `redis` client must not be used for it. One per stream.
 *  5. Heartbeat every 15 s. Every job snapshot is forwarded as `progress`; a terminal status
 *     also sends `end` and closes. The job's live channel (events.ts `liveChannel`) is forwarded
 *     as `writing` ({ batch, want, tokens, elapsedMs }) while the AI writes a batch.
 *  6. Race: the job may finish after the snapshot but before SUBSCRIBE is active, and that
 *     final publish would be missed. So after subscribing we read the job once more and close
 *     with `end` if it is already terminal.
 *  7. Cleanup (close): runs once (the `closed` flag), on client disconnect or on `end`: stops the
 *     heartbeat, disconnects the subscriber connection, ends the response.
 */
export const jobEvents = async (req: Request, res: Response) => {
  const job = await service.getJob(ctxFromReq(req), idOf(req)); // 404 before the stream opens
  res.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache, no-transform', // no-transform also stops the compression middleware
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no',
  });
  // one SSE event: "event: <name>\ndata: <json>\n\n" (the blank line ends the event)
  const send = (event: string, data: unknown) =>
    res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
  send('progress', job);
  if (service.isTerminal(job.status)) {
    send('end', job);
    return res.end();
  }

  const sub = redis.duplicate();
  let closed = false;
  // lines starting with ':' are SSE comments: the browser ignores them
  const heartbeat = setInterval(() => res.write(': heartbeat\n\n'), HEARTBEAT_MS);
  const close = () => {
    if (closed) return;
    closed = true;
    clearInterval(heartbeat);
    sub.disconnect();
    res.end();
  };
  req.on('close', close);
  sub.on('message', (channel: string, message: string) => {
    // live "AI is writing" tick (not a job snapshot): forward as-is and keep the stream open
    if (channel === liveChannel(job.id)) return send('writing', JSON.parse(message) as JobWritingTick);
    const dto = JSON.parse(message) as GenerationJobDto;
    send('progress', dto);
    if (service.isTerminal(dto.status)) {
      send('end', dto);
      close();
    }
  });
  await sub.subscribe(jobChannel(job.id), liveChannel(job.id));
  // the job may have finished between the snapshot and the subscription
  const latest = await service.getJob(ctxFromReq(req), job.id);
  if (service.isTerminal(latest.status)) {
    send('progress', latest);
    send('end', latest);
    close();
  }
};

/** GET /admin/ai-usage: usage report; scope (all / own) is decided in the service. */
export const aiUsage = async (req: Request, res: Response) =>
  sendSuccess(
    res,
    200,
    'AI usage',
    await service.getAiUsage(ctxFromReq(req), req.query as unknown as AiUsageQuery),
  );

/** GET /admin/settings: the effective AI settings. */
export const getSettings = async (_req: Request, res: Response) =>
  sendSuccess(res, 200, 'AI settings', await service.getAiSettings());

/** PUT /admin/settings: save any subset of AI settings (audited in the service). */
export const updateSettings = async (req: Request, res: Response) =>
  sendSuccess(
    res,
    200,
    'AI settings saved',
    await service.updateAiSettings(ctxFromReq(req), req.body as AiSettingsPatch),
  );
