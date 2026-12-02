import compression from 'compression';
import cookieParser from 'cookie-parser';
import cors from 'cors';
import express, { type Express } from 'express';
import helmet from 'helmet';
import swaggerUi from 'swagger-ui-express';
import { env, isProd } from './config/env';
import { buildOpenApiDocument } from './config/openapi';
import { errorHandler, notFoundHandler } from './middlewares/errorHandler';
import { accessLog, requestId } from './middlewares/requestId';
import { apiRouter } from './routes';

/** Every route is mounted under this prefix (see src/routes.ts). */
export const API_PREFIX = '/api/v1';

/**
 * Builds the Express app without connecting to anything (server.ts does that), so tests can
 * mount it with supertest.
 *
 * Order matters: request id → security → parsers → routes → 404 → error handler (LAST).
 */
export const createApp = (): Express => {
  const app = express();
  app.disable('x-powered-by');
  if (env.TRUST_PROXY) app.set('trust proxy', 1); // behind nginx / a load balancer: real client IP

  app.use(requestId);
  app.use(accessLog);

  // API docs (non-production). Mounted before helmet's CSP, which would block Swagger UI's assets.
  if (!isProd && env.API_DOCS_ENABLED) {
    const doc = buildOpenApiDocument();
    app.get(`${API_PREFIX}/docs.json`, (_req, res) => res.json(doc));
    app.use(
      `${API_PREFIX}/docs`,
      swaggerUi.serve,
      swaggerUi.setup(doc, { swaggerOptions: { withCredentials: true } }),
    );
  }

  app.use(helmet());
  app.use(
    cors({
      origin: env.FE_ORIGINS.length ? env.FE_ORIGINS : false,
      credentials: true, // cookies
      exposedHeaders: ['X-Request-Id', 'RateLimit-Remaining', 'Retry-After', 'Idempotent-Replay'],
    }),
  );
  app.use(compression());
  app.use(express.json({ limit: '1mb' }));
  app.use(cookieParser());

  app.use(API_PREFIX, apiRouter);

  app.use(notFoundHandler);
  app.use(errorHandler);
  return app;
};
