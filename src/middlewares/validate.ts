import type { NextFunction, Request, Response } from 'express';
import type { ZodType } from 'zod';

interface Schemas {
  body?: ZodType;
  query?: ZodType;
  params?: ZodType;
}

/**
 * Validate and coerce body / query / params with zod. On failure the ZodError goes to the
 * error handler (400 VALIDATION_FAILED with per-field details).
 * After this middleware, req.body / req.query / req.params hold the PARSED values.
 */
export const validate =
  (schemas: Schemas) =>
  (req: Request, _res: Response, next: NextFunction): void => {
    if (schemas.params) {
      setReqProp(req, 'params', schemas.params.parse(req.params));
    }
    if (schemas.query) {
      // Express 5 exposes req.query as a getter, so it must be redefined, not assigned.
      setReqProp(req, 'query', schemas.query.parse(req.query));
    }
    if (schemas.body) {
      req.body = schemas.body.parse(req.body ?? {});
    }
    next();
  };

const setReqProp = (req: Request, key: 'query' | 'params', value: unknown) => {
  Object.defineProperty(req, key, { value, writable: true, configurable: true, enumerable: true });
};
