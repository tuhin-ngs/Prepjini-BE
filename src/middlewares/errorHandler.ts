import type { NextFunction, Request, Response } from 'express';
import { ZodError } from 'zod';
import {
  BaseError,
  DatabaseError,
  UniqueConstraintError,
  ValidationError as SequelizeValidationError,
} from 'sequelize';
import { AppError, ErrorCode } from '../shared/errors';
import { sendError } from '../shared/response';
import { logger } from '../config/logger';
import { isProd } from '../config/env';

/** 404 for unknown routes. Registered after all routes. */
export const notFoundHandler = (req: Request, res: Response) =>
  sendError(res, 404, ErrorCode.NOT_FOUND, `Route ${req.method} ${req.path} not found`);

const zodDetails = (err: ZodError) =>
  err.issues.map((i) => ({ path: i.path.join('.'), message: i.message, code: i.code }));

/**
 * The ONE place errors become HTTP responses (registered last, after routes; LearnJini-BE
 * registered its handler before the routes so it never ran). Express 5 forwards rejected
 * promises from async handlers here automatically, so controllers don't need try/catch.
 */
export const errorHandler = (err: unknown, req: Request, res: Response, _next: NextFunction) => {
  if (res.headersSent) return;

  if (err instanceof AppError) {
    if (err.statusCode >= 500) logger.error(err.message, { code: err.code, stack: err.stack });
    // 429 thrown from a service (e.g. the per-email login lock): tell the client when to retry
    const retryAfter = (err.details as { retryAfterSec?: unknown } | undefined)?.retryAfterSec;
    if (err.statusCode === 429 && typeof retryAfter === 'number')
      res.setHeader('Retry-After', String(retryAfter));
    return sendError(res, err.statusCode, err.code, err.message, err.details);
  }

  if (err instanceof ZodError) {
    return sendError(res, 400, ErrorCode.VALIDATION_FAILED, 'Validation failed', zodDetails(err));
  }

  // express.json() parse errors
  const e = err as { type?: string; status?: number; message?: string };
  if (e?.type === 'entity.parse.failed') {
    return sendError(res, 400, ErrorCode.VALIDATION_FAILED, 'Malformed JSON body');
  }
  if (e?.type === 'entity.too.large') {
    return sendError(res, 413, ErrorCode.VALIDATION_FAILED, 'Request body too large');
  }

  if (err instanceof UniqueConstraintError) {
    return sendError(res, 409, ErrorCode.CONFLICT, 'A record with these values already exists', {
      constraint: (err.original as { constraint?: string } | undefined)?.constraint,
    });
  }
  if (err instanceof SequelizeValidationError) {
    return sendError(
      res,
      400,
      ErrorCode.VALIDATION_FAILED,
      'Validation failed',
      err.errors.map((x) => ({ path: x.path, message: x.message })),
    );
  }
  if (err instanceof DatabaseError) {
    const code = (err.original as { code?: string } | undefined)?.code;
    // 23514 check_violation, 23503 foreign_key_violation, 22P02 invalid_text_representation (bad uuid)
    if (code === '23514' || code === '22P02') {
      return sendError(res, 400, ErrorCode.VALIDATION_FAILED, 'Invalid value');
    }
    if (code === '23503') {
      return sendError(res, 409, ErrorCode.CONFLICT, 'Referenced record does not exist or is still in use');
    }
  }

  logger.error('Unhandled error', {
    error: err instanceof Error ? { name: err.name, message: err.message, stack: err.stack } : String(err),
    sequelize: err instanceof BaseError ? err.name : undefined,
    path: req.path,
    method: req.method,
  });
  return sendError(
    res,
    500,
    ErrorCode.INTERNAL_ERROR,
    isProd ? 'Something went wrong' : `Internal error: ${(err as Error)?.message ?? 'unknown'}`,
  );
};
