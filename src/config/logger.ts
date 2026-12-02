import fs from 'fs';
import path from 'path';
import winston from 'winston';
import { env, isProd, isTest } from './env';
import { getRequestContext } from '../shared/context';

// Keys whose values must never reach the logs (PII, credentials, answer keys).
const REDACT_KEYS = new Set([
  'password',
  'passwordhash',
  'password_hash',
  'token',
  'jwt',
  'authorization',
  'cookie',
  'x-access-token',
  'is_correct',
  'iscorrect',
  'correctindex',
  'correct_index',
  'rationale',
  'explanation',
  'secret',
  'apikey',
  'api_key',
]);

const redact = (value: unknown, depth = 0): unknown => {
  if (depth > 6 || value === null || typeof value !== 'object') return value;
  if (value instanceof Error) return { name: value.name, message: value.message, stack: value.stack };
  if (Array.isArray(value)) return value.map((v) => redact(v, depth + 1));
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    out[k] = REDACT_KEYS.has(k.toLowerCase()) ? '[REDACTED]' : redact(v, depth + 1);
  }
  return out;
};

const withContext = winston.format((info) => {
  const ctx = getRequestContext();
  if (ctx) {
    info.requestId ??= ctx.requestId;
    if (ctx.userId) info.userId ??= ctx.userId;
    if (ctx.tenantId) info.tenantId ??= ctx.tenantId;
  }
  for (const key of Object.keys(info)) {
    if (key !== 'level' && key !== 'message') info[key] = redact(info[key]);
  }
  return info;
});

const transports: winston.transport[] = [];
if (!isTest) {
  const logDir = path.resolve(process.cwd(), 'logs');
  fs.mkdirSync(logDir, { recursive: true });
  transports.push(
    new winston.transports.File({ filename: path.join(logDir, 'error.log'), level: 'error' }),
    new winston.transports.File({ filename: path.join(logDir, 'combined.log') }),
  );
}
transports.push(
  new winston.transports.Console({
    silent: isTest,
    format: isProd
      ? winston.format.json()
      : winston.format.combine(
          winston.format.colorize(),
          winston.format.printf(({ timestamp, level, message, requestId, ...rest }) => {
            const extra = Object.keys(rest).length ? ` ${JSON.stringify(rest)}` : '';
            const rid = requestId ? ` [${String(requestId).slice(0, 8)}]` : '';
            return `${timestamp} ${level}${rid}: ${message}${extra}`;
          }),
        ),
  }),
);

/** App logger: logger.info/warn/error(message, meta). requestId/userId/tenantId are added automatically. */
export const logger = winston.createLogger({
  level: env.LOG_LEVEL,
  format: winston.format.combine(
    winston.format.timestamp(),
    winston.format.errors({ stack: true }),
    withContext(),
    winston.format.json(),
  ),
  transports,
});
