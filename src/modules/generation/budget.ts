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
 * Budgets and quotas (spec §6.8, US-2.6). Days run midnight to midnight in India (IST, UTC+5:30).
 * - Platform daily spend cap: checked before a job starts and between batches; jobs pause at 100%.
 * - Per-teacher daily question quota (job targets) and concurrent-job limit: at job creation.
 * - Alert to super admins once a day at 80% of the cap.
 * Errors (AI-plan §10): cap → 402 BUDGET_EXCEEDED; quota/concurrency → 429 RATE_LIMITED + reason.
 */
const IST_OFFSET_MS = (5 * 60 + 30) * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;

/** Start of the current IST day, as a UTC Date. */
export const istDayStart = (now = new Date()) =>
  new Date(Math.floor((now.getTime() + IST_OFFSET_MS) / DAY_MS) * DAY_MS - IST_OFFSET_MS);

/** Start of the next IST day (when paused jobs resume). */
export const nextIstMidnight = (now = new Date()) => new Date(istDayStart(now).getTime() + DAY_MS);

/** "2026-12-02" for the current IST day. */
export const istDate = (now = new Date()) =>
  new Date(now.getTime() + IST_OFFSET_MS).toISOString().slice(0, 10);

export const capMicros = (s: AiSettings) => Math.round(s.aiDailyBudgetUsd * 1_000_000);

/** Today's platform spend (micro-USD). */
export const spentToday = () => repo.sumCostSince(istDayStart());

/** True once today's spend has reached the cap (jobs pause). */
export const isBudgetExhausted = async (s: AiSettings) => (await spentToday()) >= capMicros(s);

/** Throws if this request may not start a job of `target` questions. Teachers get quota + concurrency. */
export const checkBudget = async (ctx: Ctx, s: AiSettings, target: number) => {
  const spent = await spentToday();
  await maybeAlert(spent, s);
  if (spent >= capMicros(s)) {
    throw new AppError(
      402,
      ErrorCode.BUDGET_EXCEEDED,
      "Today's AI budget is used up. New questions can be generated again tomorrow.",
      { reason: 'platform_budget' },
    );
  }
  if (ctx.role !== 'teacher') return; // admins are only bound by the platform cap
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
  if ((await repo.countActiveJobsBy(ctx.userId)) >= s.teacherConcurrentJobs) {
    throw rateLimited(`You can run up to ${s.teacherConcurrentJobs} generation jobs at a time.`, {
      reason: 'concurrency',
      limit: s.teacherConcurrentJobs,
    });
  }
};

/** Email (and optionally Slack) super admins once per IST day when spend reaches 80% of the cap. */
export const maybeAlert = async (spentMicros: number, s: AiSettings) => {
  const cap = capMicros(s);
  if (cap <= 0 || spentMicros < cap * 0.8) return;
  try {
    const first = await cacheRedis.set(`ai:alert80:${istDate()}`, '1', 'EX', 2 * 24 * 3600, 'NX');
    if (first !== 'OK') return;
  } catch {
    return; // Redis down: skip rather than spam
  }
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
    logger.error('[ai] budget alert failed', { error: (err as Error).message });
  }
};
