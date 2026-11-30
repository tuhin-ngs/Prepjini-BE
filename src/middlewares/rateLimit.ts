import type { NextFunction, Request, Response } from 'express';
import { cacheRedis } from '../config/redis';
import { logger } from '../config/logger';
import { rateLimited } from '../shared/errors';

interface RateLimitOptions {
  /** Unique name, part of the Redis key, e.g. 'auth.login'. */
  name: string;
  windowSec: number;
  max: number;
  /** 'ip' for anonymous endpoints; 'user' falls back to ip when not logged in. */
  by?: 'ip' | 'user';
}

/**
 * Fixed-window rate limiter on Redis (spec §15.2: auth, answer, practice-check and
 * generation endpoints). Fails OPEN: if Redis is unavailable the request is allowed and a
 * warning is logged, so a Redis outage never locks users out.
 */
export const rateLimit = ({ name, windowSec, max, by = 'ip' }: RateLimitOptions) => {
  return async (req: Request, res: Response, next: NextFunction) => {
    const subject = by === 'user' && req.user ? `u:${req.user.id}` : `ip:${req.ip}`;
    const windowStart = Math.floor(Date.now() / 1000 / windowSec);
    const key = `rl:${name}:${subject}:${windowStart}`;

    let count: number;
    try {
      const results = await cacheRedis
        .multi()
        .incr(key)
        .expire(key, windowSec + 1)
        .exec();
      count = Number(results?.[0]?.[1] ?? 0);
    } catch (err) {
      logger.warn('[rateLimit] redis unavailable, allowing request', { name, error: (err as Error).message });
      return next();
    }

    const resetSec = (windowStart + 1) * windowSec - Math.floor(Date.now() / 1000);
    res.setHeader('RateLimit-Limit', String(max));
    res.setHeader('RateLimit-Remaining', String(Math.max(0, max - count)));
    res.setHeader('RateLimit-Reset', String(resetSec));

    if (count > max) {
      res.setHeader('Retry-After', String(resetSec));
      throw rateLimited(undefined, { retryAfterSec: resetSec });
    }
    next();
  };
};
