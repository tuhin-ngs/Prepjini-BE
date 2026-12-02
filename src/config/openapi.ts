import { OpenAPIRegistry, OpenApiGeneratorV31 } from '@asteasolutions/zod-to-openapi';
import type { ZodType } from 'zod';
import { z } from '../shared/zod';
import { ErrorCode } from '../shared/errors';

/**
 * OpenAPI 3.1 generated from the same zod schemas that validate requests (BE-plan §4 S0.4).
 * The FE runs `openapi-typescript` against /api/v1/docs.json to get its API types.
 *
 * Every response is documented inside the LearnJini envelope.
 */
export const registry = new OpenAPIRegistry();

registry.registerComponent('securitySchemes', 'cookieAuth', { type: 'apiKey', in: 'cookie', name: 'jwt' });
registry.registerComponent('securitySchemes', 'tokenHeader', {
  type: 'apiKey',
  in: 'header',
  name: 'x-access-token',
});

/** Shape of every error response (documented once, reused by all routes). */
export const ErrorEnvelopeSchema = registry.register(
  'ErrorEnvelope',
  z.object({
    status: z.literal(false),
    statusCode: z.number().int(),
    message: z.string(),
    code: z.enum(Object.values(ErrorCode) as [string, ...string[]]),
    details: z.unknown().optional(),
  }),
);

/** Wrap a payload schema in the success envelope {status, statusCode, message, payload}. */
export const envelope = <T extends ZodType>(payload: T) =>
  z.object({
    status: z.literal(true),
    statusCode: z.number().int(),
    message: z.string(),
    payload,
  });

/** List response schema: { items: T[], nextCursor }. Use as `response: pageOf(MyDto)`. */
export const pageOf = <T extends ZodType>(item: T) =>
  z.object({ items: z.array(item), nextCursor: z.string().nullable() });

const ERROR_TEXT: Record<number, string> = {
  400: 'VALIDATION_FAILED',
  401: 'UNAUTHENTICATED',
  402: 'ENTITLEMENT_REQUIRED',
  403: 'FORBIDDEN',
  404: 'NOT_FOUND',
  409: 'CONFLICT',
  429: 'RATE_LIMITED',
};

interface RouteDoc {
  method: 'get' | 'post' | 'put' | 'patch' | 'delete';
  /** Express-style path relative to /api/v1, e.g. '/admin/users/:id' */
  path: string;
  tag: string;
  summary: string;
  description?: string;
  auth?: boolean;
  body?: ZodType;
  query?: ZodType;
  params?: ZodType;
  response?: ZodType;
  successStatus?: number;
  errors?: number[];
}

/** Register one route in the OpenAPI document. Call it next to the route definition. */
export const docRoute = (d: RouteDoc) => {
  const auth = d.auth ?? true;
  const errors = new Set([400, 500, ...(auth ? [401] : []), ...(d.errors ?? [])]);
  const responses: Record<string, unknown> = {
    [d.successStatus ?? 200]: {
      description: 'Success',
      content: { 'application/json': { schema: envelope(d.response ?? z.null()) } },
    },
  };
  for (const status of [...errors].sort()) {
    responses[status] = {
      description: ERROR_TEXT[status] ?? 'INTERNAL_ERROR',
      content: { 'application/json': { schema: ErrorEnvelopeSchema } },
    };
  }
  registry.registerPath({
    method: d.method,
    path: `/api/v1${d.path.replace(/:([A-Za-z_]+)/g, '{$1}')}`,
    tags: [d.tag],
    summary: d.summary,
    description: d.description,
    security: auth ? [{ cookieAuth: [] }, { tokenHeader: [] }] : [],
    request: {
      ...(d.params ? { params: d.params as never } : {}),
      ...(d.query ? { query: d.query as never } : {}),
      ...(d.body ? { body: { content: { 'application/json': { schema: d.body } } } } : {}),
    },
    responses: responses as never,
  });
};

/** The full OpenAPI 3.1 document (served at /api/v1/docs.json, written by `npm run openapi`). */
export const buildOpenApiDocument = () =>
  new OpenApiGeneratorV31(registry.definitions).generateDocument({
    openapi: '3.1.0',
    info: {
      title: 'Prepjini Assessment Engine API',
      version: '0.1.0',
      description:
        'All responses use the envelope `{status, statusCode, message, payload}`; errors use ' +
        '`{status:false, statusCode, message, code, details?}`. Auth: HTTP-only `jwt` cookie (set by /auth/login) ' +
        'or `x-access-token` header.',
    },
    servers: [{ url: '/' }],
  });
