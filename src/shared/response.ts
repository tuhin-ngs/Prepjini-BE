import type { Response } from 'express';
import type { ErrorCode } from './errors';

/**
 * LearnJini response envelope (same shape as LearnJini-BE helpers/Common.ts), plus a
 * machine-readable `code` on errors.
 *
 *   success: { status: true,  statusCode, message, payload }
 *   error:   { status: false, statusCode, message, code, details? }
 *
 * Lists put `{ items, nextCursor }` inside `payload`.
 */
export interface SuccessEnvelope<T> {
  status: true;
  statusCode: number;
  message: string;
  payload: T;
}

export interface ErrorEnvelope {
  status: false;
  statusCode: number;
  message: string;
  code: ErrorCode;
  details?: unknown;
}

/** Send a success envelope. Controllers end with `return sendSuccess(res, 200, 'Msg', payload)`. */
export const sendSuccess = <T>(res: Response, statusCode: number, message: string, payload: T) => {
  const body: SuccessEnvelope<T> = { status: true, statusCode, message, payload };
  return res.status(statusCode).json(body);
};

/** Send an error envelope. Only the error handler uses this; services throw AppError instead. */
export const sendError = (
  res: Response,
  statusCode: number,
  code: ErrorCode,
  message: string,
  details?: unknown,
) => {
  const body: ErrorEnvelope = { status: false, statusCode, message, code };
  if (details !== undefined) body.details = details;
  return res.status(statusCode).json(body);
};
