/**
 * Stable, machine-readable error codes (spec §13.1 + BE-plan §4 S0.3).
 * The FE switches on `code`, never on `message`.
 */
export const ErrorCode = {
  VALIDATION_FAILED: 'VALIDATION_FAILED',
  NOT_FOUND: 'NOT_FOUND',
  FORBIDDEN: 'FORBIDDEN',
  UNAUTHENTICATED: 'UNAUTHENTICATED',
  ENTITLEMENT_REQUIRED: 'ENTITLEMENT_REQUIRED',
  BUDGET_EXCEEDED: 'BUDGET_EXCEEDED',
  POOL_INSUFFICIENT: 'POOL_INSUFFICIENT',
  ATTEMPT_CLOSED: 'ATTEMPT_CLOSED',
  CONFLICT: 'CONFLICT',
  RATE_LIMITED: 'RATE_LIMITED',
  INTERNAL_ERROR: 'INTERNAL_ERROR',
} as const;

export type ErrorCode = (typeof ErrorCode)[keyof typeof ErrorCode];

/** Throw from services; the error handler turns it into {status:false, statusCode, message, code, details}. */
export class AppError extends Error {
  constructor(
    public readonly statusCode: number,
    public readonly code: ErrorCode,
    message: string,
    public readonly details?: unknown,
  ) {
    super(message);
    this.name = 'AppError';
  }
}

// Small factories so services read naturally: `throw notFound('Question not found')`.
export const validationFailed = (message = 'Validation failed', details?: unknown) =>
  new AppError(400, ErrorCode.VALIDATION_FAILED, message, details);
export const unauthenticated = (message = 'Authentication required') =>
  new AppError(401, ErrorCode.UNAUTHENTICATED, message);
export const forbidden = (message = 'You do not have permission to do this') =>
  new AppError(403, ErrorCode.FORBIDDEN, message);
export const notFound = (message = 'Not found') => new AppError(404, ErrorCode.NOT_FOUND, message);
export const conflict = (message: string, details?: unknown) =>
  new AppError(409, ErrorCode.CONFLICT, message, details);
export const rateLimited = (message = 'Too many requests, please try again later', details?: unknown) =>
  new AppError(429, ErrorCode.RATE_LIMITED, message, details);
export const entitlementRequired = (key: string, upgradePlanCodes: string[] = []) =>
  new AppError(402, ErrorCode.ENTITLEMENT_REQUIRED, 'Your plan does not include this feature', {
    key,
    upgradePlanCodes,
  });
