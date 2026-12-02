import { cacheRedis } from '../config/redis';
import { logger } from '../config/logger';

// Port of LearnJini-BE helpers/redisCache.ts: cache-aside, falls back to the loader on any Redis
// error, and concurrent misses for the same key share one loader call.
const inFlight = new Map<string, Promise<string>>();

/** Cache-aside returning the raw JSON string (use getOrSetJson unless you need the string). */
export async function getOrSetRaw(
  key: string,
  ttlSeconds: number,
  loader: () => Promise<unknown>,
): Promise<string> {
  try {
    const cached = await cacheRedis.get(key);
    if (cached != null) {
      logger.debug('[cache] hit', { key });
      return cached;
    }
  } catch (err) {
    logger.warn('[cache] get failed, using source', { key, error: (err as Error).message });
  }

  const pending = inFlight.get(key);
  if (pending) return pending;

  const load = (async () => {
    try {
      const json = JSON.stringify(await loader());
      cacheRedis
        .set(key, json, 'EX', ttlSeconds)
        .catch((err: Error) => logger.warn('[cache] set failed', { key, error: err.message }));
      return json;
    } finally {
      inFlight.delete(key);
    }
  })();

  inFlight.set(key, load);
  return load;
}

/** Return the cached value for `key`, or run `loader`, cache it for ttlSeconds and return it. */
export async function getOrSetJson<T>(key: string, ttlSeconds: number, loader: () => Promise<T>): Promise<T> {
  return JSON.parse(await getOrSetRaw(key, ttlSeconds, loader)) as T;
}

/** Delete cache keys. Never throws: a failed invalidation is logged, and the TTL bounds staleness. */
export async function invalidate(...keys: string[]): Promise<void> {
  if (!keys.length) return;
  try {
    await cacheRedis.del(...keys);
  } catch (err) {
    logger.warn('[cache] invalidate failed', { keys, error: (err as Error).message });
  }
}
