import { randomUUID } from 'crypto';
import type { NextFunction, Request, Response } from 'express';
import { requestContext } from '../shared/context';
import { logger } from '../config/logger';

const VALID_ID = /^[A-Za-z0-9._-]{8,100}$/;

/** Assigns a request id, echoes it in X-Request-Id and opens the logging context. */
export const requestId = (req: Request, res: Response, next: NextFunction) => {
  const incoming = req.header('x-request-id');
  const id = incoming && VALID_ID.test(incoming) ? incoming : randomUUID();
  req.requestId = id;
  res.setHeader('X-Request-Id', id);
  requestContext.run({ requestId: id }, () => next());
};

/** One access-log line per request (method, path, status, duration). No bodies, no query strings. */
export const accessLog = (req: Request, res: Response, next: NextFunction) => {
  const started = process.hrtime.bigint();
  res.on('finish', () => {
    const ms = Number(process.hrtime.bigint() - started) / 1e6;
    logger.http(`${req.method} ${req.baseUrl}${req.path} ${res.statusCode} ${ms.toFixed(1)}ms`);
  });
  next();
};
