import type { NextFunction, Request, Response } from 'express';
import { redis } from '../config/redis';
import { logger } from '../config/logger';
import { conflict, validationFailed } from '../shared/errors';

const TTL_SEC = 24 * 3600;
const KEY_RE = /^[A-Za-z0-9_-]{8,128}$/;

interface Stored {
  state: 'pending' | 'done';
  statusCode?: number;
  body?: unknown;
}

/**
 * Idempotency-Key support for retry-able mutations (spec §13.1, stored 24 h in Redis).
 * - No header: request runs normally.
 * - Same key again after completion: the stored response is replayed (header Idempotent-Replay: true).
 * - Same key while the first request is still running: 409 CONFLICT.
 * - 5xx responses are not stored, so the client can retry.
 * Fails open if Redis is unavailable.
 */
export const idempotency = async (req: Request, res: Response, next: NextFunction) => {
  const header = req.header('idempotency-key');
  if (!header) return next();
  if (!KEY_RE.test(header)) throw validationFailed('Idempotency-Key must be 8-128 characters [A-Za-z0-9_-]');

  const who = req.user?.id ?? `ip:${req.ip}`;
  const key = `idem:${who}:${req.method}:${req.baseUrl}${req.path}:${header}`;

  try {
    const existing = await redis.get(key);
    if (existing) {
      const stored = JSON.parse(existing) as Stored;
      if (stored.state === 'pending')
        throw conflict('A request with this Idempotency-Key is still in progress');
      res.setHeader('Idempotent-Replay', 'true');
      return res.status(stored.statusCode ?? 200).json(stored.body);
    }
    const acquired = await redis.set(
      key,
      JSON.stringify({ state: 'pending' } satisfies Stored),
      'EX',
      TTL_SEC,
      'NX',
    );
    if (!acquired) throw conflict('A request with this Idempotency-Key is still in progress');
  } catch (err) {
    if ((err as { code?: string }).code === 'CONFLICT') throw err;
    logger.warn('[idempotency] redis unavailable, running without idempotency', {
      error: (err as Error).message,
    });
    return next();
  }

  const originalJson = res.json.bind(res);
  res.json = (body: unknown) => {
    const write =
      res.statusCode >= 500
        ? redis.del(key)
        : redis.set(
            key,
            JSON.stringify({ state: 'done', statusCode: res.statusCode, body } satisfies Stored),
            'EX',
            TTL_SEC,
          );
    write.catch((err: Error) =>
      logger.warn('[idempotency] failed to store response', { error: err.message }),
    );
    return originalJson(body);
  };
  next();
};
