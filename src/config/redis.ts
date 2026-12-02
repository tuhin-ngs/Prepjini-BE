import Redis, { type RedisOptions } from 'ioredis';
import { env } from './env';
import { logger } from './logger';

/**
 * Three Redis connections with different failure behaviour (pattern from LearnJini-BE
 * queue.config.ts + redisCache.config.ts):
 *
 * - `redis`        general client: locks, idempotency keys, password-reset tokens, pub/sub
 *                  publishing. Retries a few times, then errors.
 * - `cacheRedis`   fail-fast client for caches and rate limits. If Redis is down, callers fall
 *                  back to Postgres / let the request through instead of hanging.
 * - `bullConnectionOptions`  options for BullMQ. BullMQ requires maxRetriesPerRequest: null
 *                  (commands wait forever while Redis is down), so it must never share a
 *                  client with the cache.
 */
const base: RedisOptions = {
  host: env.REDIS_HOST,
  port: env.REDIS_PORT,
  password: env.REDIS_PASSWORD || undefined,
  db: env.REDIS_DB,
};

// lazyConnect: importing this module never opens a socket; server.ts / worker.ts call connectRedis().
export const redis = new Redis({
  ...base,
  keyPrefix: env.REDIS_KEY_PREFIX,
  maxRetriesPerRequest: 3,
  lazyConnect: true,
});

// Fail-fast client for caches and rate limits (see the header comment).
export const cacheRedis = new Redis({
  ...base,
  keyPrefix: env.REDIS_KEY_PREFIX,
  maxRetriesPerRequest: 1,
  enableOfflineQueue: false,
  commandTimeout: 1000,
  lazyConnect: true,
});

/** Connect both clients. Throws if Redis is unreachable so the process fails fast at boot. */
export const connectRedis = async () => {
  await Promise.all([redis.connect(), cacheRedis.connect()]);
};

// BullMQ does not support ioredis keyPrefix; it uses its own `prefix` option (see queue.config.ts).
export const bullConnectionOptions: RedisOptions = { ...base, maxRetriesPerRequest: null };

redis.on('error', (err) => logger.error('[redis] connection error', { error: err.message }));
cacheRedis.on('error', (err) => logger.error('[redis:cache] connection error', { error: err.message }));

/** true if Redis answers PING (used by /health). */
export const pingRedis = async (): Promise<boolean> => {
  try {
    return (await redis.ping()) === 'PONG';
  } catch {
    return false;
  }
};

/** Close both clients (graceful shutdown, tests). */
export const closeRedis = async () => {
  await Promise.allSettled([redis.quit(), cacheRedis.quit()]);
};
