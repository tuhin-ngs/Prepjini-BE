import { env } from '../../config/env';
import { logger } from '../../config/logger';
import { cacheRedis } from '../../config/redis';
import type { Ctx } from '../../shared/ctx';
import { enqueueEmail } from '../../shared/email';
import { AppError, ErrorCode, rateLimited } from '../../shared/errors';
import * as identity from '../identity/service';
import * as repo from './repo';
import { quotaFor, type AiSettings } from './settings';

/**
 * Budgets and quotas for AI question generation (spec §6.8, US-2.6, AI-plan §4 S2 item 2).
 *
 * Why this exists: every AI call costs real money. This file stops the platform (and any single
 * teacher) from spending more than the limits set by admins.
 *
 * Where it sits in the flow:
 * - service.ts `planGeneration()` calls `checkBudget()` before it creates a new job.
 * - processors/generate.ts calls `isBudgetExhausted()` before each batch, and pauses the job
 *   until `nextIstMidnight()` when the cap is hit.
 * - service.ts `getAiUsage()` calls `spentToday()` for the admin usage report.
 *
 * Rules:
 * - Days run midnight to midnight in India (IST, UTC+5:30), not UTC.
 * - Platform daily spend cap: checked before a job starts and between batches; jobs pause at 100%.
 * - Per-teacher daily question quota (sum of job targets) and concurrent-job limit: checked at
 *   job creation only.
 * - Alert to super admins once a day when spend reaches 80% of the cap.
 *
 * Errors (AI-plan §10): cap → 402 BUDGET_EXCEEDED; quota/concurrency → 429 RATE_LIMITED with
 * `details.reason` ('teacher_quota' | 'concurrency') so the FE can show the right message.
 */

/** IST is UTC + 5 hours 30 minutes. This is that offset in milliseconds (19,800,000 ms). */
const IST_OFFSET_MS = (5 * 60 + 30) * 60 * 1000;
/** Length of one day in milliseconds (86,400,000 ms). India has no daylight saving, so every day is this long. */
const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * Start of the current IST day (00:00 IST), returned as a normal UTC `Date`.
 * Used as the "since" for today's spend and today's quota sums.
 *
 * How the maths works (Date.getTime() is always milliseconds since 1970-01-01 UTC):
 * 1. Add the IST offset. Now the number reads as the IST wall-clock time "pretending to be UTC".
 * 2. Divide by DAY_MS and floor: that cuts off the hours/minutes, leaving the IST date only.
 * 3. Multiply back by DAY_MS: that is 00:00 of that IST date, still "pretending to be UTC".
 * 4. Subtract the IST offset again to get the real UTC instant of IST midnight.
 *
 * Worked example: now = 2026-12-02T20:00Z (which is 2026-12-03 01:30 IST).
 * 1. +5:30 → 2026-12-03T01:30 (IST wall clock).
 * 2–3. floor to the day → 2026-12-03T00:00.
 * 4. −5:30 → 2026-12-02T18:30Z. That is exactly 00:00 IST on 3 December.
 *
 * @param now The moment to look at (defaults to the current time; tests pass a fixed date).
 */
export const istDayStart = (now = new Date()) =>
  new Date(Math.floor((now.getTime() + IST_OFFSET_MS) / DAY_MS) * DAY_MS - IST_OFFSET_MS);

/**
 * Start of the next IST day (the coming 00:00 IST) as a UTC `Date`.
 * A job paused because the budget ran out resumes at this time (it is saved as `resume_at`).
 * Example: now = 2026-12-02T20:00Z → 2026-12-03T18:30Z (00:00 IST on 4 December).
 */
export const nextIstMidnight = (now = new Date()) => new Date(istDayStart(now).getTime() + DAY_MS);

/**
 * The current IST date as a "YYYY-MM-DD" string, e.g. "2026-12-02".
 * Shift the time by +5:30, then take the date part of the ISO string. Used in Redis keys that must
 * change once per IST day (for example the 80% alert flag).
 */
export const istDate = (now = new Date()) =>
  new Date(now.getTime() + IST_OFFSET_MS).toISOString().slice(0, 10);

/**
 * The platform daily cap converted from US dollars to micro-USD (1 USD = 1,000,000 micro-USD).
 * The ledger stores costs as whole micro-USD numbers to avoid floating-point rounding errors,
 * so we compare in the same unit. Example: $20 → 20,000,000.
 */
export const capMicros = (s: AiSettings) => Math.round(s.aiDailyBudgetUsd * 1_000_000);

/** Today's platform-wide AI spend in micro-USD: sum of all ledger rows since 00:00 IST. */
export const spentToday = () => repo.sumCostSince(istDayStart());

/**
 * True once today's spend has reached (or passed) the cap. The generate worker calls this
 * before each batch; when true, the job is paused until the next IST midnight.
 */
export const isBudgetExhausted = async (s: AiSettings) => (await spentToday()) >= capMicros(s);

/**
 * Throws if this request may not start a job of `target` questions. Returns nothing when allowed.
 *
 * @param ctx    The caller (role + userId are used).
 * @param s      Current AI settings (cap, quotas, concurrency limit).
 * @param target How many questions the new job will try to generate.
 * @throws AppError 402 BUDGET_EXCEEDED (reason 'platform_budget') when today's cap is used up.
 * @throws 429 RATE_LIMITED (reason 'teacher_quota') when the teacher would go over the daily quota.
 * @throws 429 RATE_LIMITED (reason 'concurrency') when the teacher already runs too many jobs.
 *
 * Order of checks (cheapest and most global first):
 * 1. Read today's spend and maybe send the 80% alert (so the alert fires even if we reject here).
 * 2. Platform cap: applies to everyone, admins included. Nobody can spend past it.
 * 3. If the caller is not a teacher, stop here. The other roles that may generate are admins
 *    (trusted staff who run seed jobs and fill the bank), so they are only bound by the platform cap.
 * 4. Teacher daily quota: questions already requested today + this target must fit.
 * 5. Teacher concurrency: count of their queued/running/paused jobs must be below the limit.
 */
export const checkBudget = async (ctx: Ctx, s: AiSettings, target: number) => {
  // 1. today's spend (+ 80% alert check)
  const spent = await spentToday();
  await maybeAlert(spent, s);
  // 2. platform cap
  if (spent >= capMicros(s)) {
    throw new AppError(
      402,
      ErrorCode.BUDGET_EXCEEDED,
      "Today's AI budget is used up. New questions can be generated again tomorrow.",
      { reason: 'platform_budget' },
    );
  }
  // 3. admins skip the per-teacher limits
  if (ctx.role !== 'teacher') return; // admins are only bound by the platform cap
  // 4. per-teacher daily quota (personal override wins over the default, see quotaFor)
  const used = await repo.sumTargetsSince(ctx.userId, istDayStart());
  const quota = quotaFor(s, ctx.userId);
  if (used + target > quota) {
    throw rateLimited(
      `You can generate up to ${quota} questions a day (${Math.max(0, quota - used)} left today).`,
      {
        reason: 'teacher_quota',
        quota,
        used,
      },
    );
  }
  // 5. per-teacher concurrent jobs
  if ((await repo.countActiveJobsBy(ctx.userId)) >= s.teacherConcurrentJobs) {
    throw rateLimited(`You can run up to ${s.teacherConcurrentJobs} generation jobs at a time.`, {
      reason: 'concurrency',
      limit: s.teacherConcurrentJobs,
    });
  }
};

/**
 * Email (and optionally Slack) super admins once per IST day when spend reaches 80% of the cap.
 * Never throws: an alert problem must not block generation.
 *
 * @param spentMicros Today's spend in micro-USD.
 * @param s           Current settings (for the cap).
 *
 * Steps:
 * 1. Return early if there is no cap (cap 0) or spend is still below 80%.
 * 2. "Once per day" guard: Redis `SET ai:alert80:{IST date} 1 EX 2 days NX`.
 *    NX means "only set if the key does not exist yet". Exactly one caller per day gets 'OK';
 *    every later caller (even on other servers) gets null and returns. The key name contains the
 *    IST date, so tomorrow uses a new key. The 2-day expiry just cleans old keys up.
 * 3. If Redis is down we skip the alert: better to miss one alert than to send one on every request.
 * 4. Build the message, log it, queue one email per active super admin (through the email queue),
 *    and POST to the Slack webhook if one is configured (5 s timeout).
 * 5. Any send error is logged, not thrown.
 */
export const maybeAlert = async (spentMicros: number, s: AiSettings) => {
  // 1. below 80% (or no cap) → nothing to do
  const cap = capMicros(s);
  if (cap <= 0 || spentMicros < cap * 0.8) return;
  // 2–3. first caller today wins the Redis flag; everyone else returns
  try {
    const first = await cacheRedis.set(`ai:alert80:${istDate()}`, '1', 'EX', 2 * 24 * 3600, 'NX');
    if (first !== 'OK') return;
  } catch {
    return; // Redis down: skip rather than spam
  }
  // 4. build and send the alert
  const pct = Math.round((spentMicros / cap) * 100);
  const text = `Prepjini AI spend is at ${pct}% of today's cap ($${(spentMicros / 1e6).toFixed(2)} of $${s.aiDailyBudgetUsd}).`;
  logger.warn(`[ai] ${text}`);
  try {
    for (const to of await identity.superAdminEmails()) {
      await enqueueEmail({ template: 'ai_budget_alert', to, data: { text, percent: String(pct) } });
    }
    if (env.AI_ALERT_SLACK_WEBHOOK) {
      await fetch(env.AI_ALERT_SLACK_WEBHOOK, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ text }),
        signal: AbortSignal.timeout(5000),
      });
    }
  } catch (err) {
    // 5. log and move on
    logger.error('[ai] budget alert failed', { error: (err as Error).message });
  }
};
