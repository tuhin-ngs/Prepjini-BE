import crypto from 'crypto';
import { cacheRedis } from '../config/redis';
import { logger } from '../config/logger';
import { rateLimited } from './errors';

/**
 * Limit FAILED attempts per subject (e.g. per email on login), on Redis.
 *
 * Unlike the per-IP rateLimit middleware (counts every request), this counts only failures, so:
 * - one account cannot be password-guessed from many IPs (the lock follows the email);
 * - a whole classroom behind one school IP is not blocked by each other's logins.
 *
 * Window: starts at the FIRST failure and lasts `windowSec`; once `max` failures are reached,
 * further attempts get 429 until the window ends (Retry-After = seconds left). A success
 * clears the counter. Fails OPEN: if Redis is down, attempts are allowed (logged).
 * The subject is hashed, so emails never appear in Redis keys.
 */
export const failureLimit = ({ name, max, windowSec }: { name: string; max: number; windowSec: number }) => {
  const keyOf = (subject: string) =>
    `fl:${name}:${crypto.createHash('sha256').update(subject.toLowerCase()).digest('hex')}`;

  return {
    /** Throw 429 RATE_LIMITED if `subject` already has `max` failures in the current window. */
    async assertAllowed(subject: string): Promise<void> {
      let count: number;
      let ttl: number;
      try {
        const [c, t] = await Promise.all([cacheRedis.get(keyOf(subject)), cacheRedis.ttl(keyOf(subject))]);
        count = Number(c ?? 0);
        ttl = t;
      } catch (err) {
        logger.warn('[failureLimit] redis unavailable, allowing attempt', {
          name,
          error: (err as Error).message,
        });
        return;
      }
      if (count >= max) {
        const retryAfterSec = ttl > 0 ? ttl : windowSec;
        throw rateLimited(
          `Too many failed attempts. Try again in ${Math.ceil(retryAfterSec / 60)} minute(s).`,
          { retryAfterSec },
        );
      }
    },

    /** Count one failure. The window's clock starts with the first failure (EXPIRE … NX). */
    async recordFailure(subject: string): Promise<void> {
      try {
        await cacheRedis.multi().incr(keyOf(subject)).expire(keyOf(subject), windowSec, 'NX').exec();
      } catch (err) {
        logger.warn('[failureLimit] could not record failure', { name, error: (err as Error).message });
      }
    },

    /** Clear the counter (call after a success). */
    async reset(subject: string): Promise<void> {
      try {
        await cacheRedis.del(keyOf(subject));
      } catch {
        /* best-effort: the key expires on its own */
      }
    },
  };
};
