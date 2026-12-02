import type { Job } from 'bullmq';
import { logger } from '../../../config/logger';
import { getQueue, QUEUE_NAMES } from '../../../config/queue.config';
import { contentHash, sanitizeMd } from '../../../content';
import { systemCtx } from '../../../shared/ctx';
import { AiError, cosine, embeddingText, PROMPT_VERSION, type FakeOptions } from '../../../ai';
import type { RetryOptions } from '../../../ai/retry';
import type { AiProvider } from '../../../shared/enums';
import type { GeneratedItem } from '../../questionbank/service';
import * as questionbank from '../../questionbank/service';
import * as taxonomy from '../../taxonomy/service';
import { isBudgetExhausted, istDate, nextIstMidnight } from '../budget';
import { publishProgress } from '../events';
import { createMeteredGenerator } from '../ledger';
import { keyIndexOf, toBankItem } from '../mapper';
import * as repo from '../repo';
import { invalidatePoolCache, refreshLock, releaseLock, toJobDto, type Bucket } from '../service';
import { getSettings } from '../settings';
import { batchChecks, staticChecks } from '../staticChecks';
import { decideStatus, failedVerificationJson, verificationJson, type VerificationJson } from '../verify';

/**
 * The generation worker (spec §6.5). One BullMQ job = one generation_jobs row.
 *   loop in batches of 10 until accepted ≥ target, OR 3 batches in a row add < 3 (saturation),
 *   OR the daily budget is hit (→ paused until the next IST midnight).
 *   per batch: generate → zod → static checks → batch rule → exact-dup pre-check → embed →
 *              near-dup (bank + this job) → verify (5 at a time) → insert (as `generated`) →
 *              store embedding + verification (→ auto_verified / needs_review)
 * Idempotent and resumable: counters are committed after every batch, and a re-run first
 * re-verifies this job's questions still in `generated` (crash between insert and verify).
 */
const BATCH_SIZE = 10;
const VERIFY_CONCURRENCY = 5;
const SATURATION_BATCHES = 3;
const SATURATION_MIN_NEW = 3;

export interface RunOptions {
  provider?: AiProvider;
  fake?: FakeOptions;
  retry?: RetryOptions;
  /** Random source for the batch reshuffle (tests). */
  random?: () => number;
}

/** Run fn over items, at most `limit` at a time, keeping order. */
export const mapLimit = async <T, R>(items: T[], limit: number, fn: (x: T, i: number) => Promise<R>) => {
  const out = new Array<R>(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i], i);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return out;
};

const bump = (counts: Record<string, number>, reason: string, by = 1) => {
  if (by > 0) counts[reason] = (counts[reason] ?? 0) + by;
};

type Outcome = 'completed' | 'partially_completed' | 'paused' | 'cancelled' | 'skipped';

export const runGenerationJob = async (jobId: string, opts: RunOptions = {}): Promise<Outcome> => {
  const job = await repo.findJob(jobId);
  if (!job || !['queued', 'running', 'paused'].includes(job.status)) return 'skipped';
  if (job.status === 'paused' && job.resumeAt && job.resumeAt.getTime() > Date.now()) return 'skipped';

  const s = await getSettings();
  const bucket: Bucket = { subtopicId: job.subtopicId, language: job.language, difficulty: job.difficulty };
  const ctx = systemCtx(job.tenantId, job.requestedBy);
  const { generator, totals } = createMeteredGenerator(
    { tenantId: job.tenantId, userId: job.requestedBy, jobId },
    { provider: opts.provider, fake: opts.fake, retry: opts.retry },
  );
  const genModel = () => generator.provider; // provider name for aiModel fallback
  const counters = {
    produced: job.producedCount,
    accepted: job.acceptedCount,
    flagged: job.flaggedCount,
    rejections: { ...(job.rejectionCounts ?? {}) } as Record<string, number>,
    baseCost: Number(job.costUsdMicros ?? 0),
  };

  const save = async (extra: Record<string, unknown> = {}) => {
    await repo.updateJob(jobId, {
      producedCount: counters.produced,
      acceptedCount: counters.accepted,
      flaggedCount: counters.flagged,
      rejectionCounts: counters.rejections,
      costUsdMicros: counters.baseCost + totals.costUsdMicros,
      ...extra,
    });
    const fresh = await repo.findJob(jobId);
    if (fresh) await publishProgress(toJobDto(fresh));
    return fresh;
  };

  const pause = async (): Promise<Outcome> => {
    const resumeAt = nextIstMidnight();
    const ok = await repo.transitionJob(jobId, ['queued', 'running'], { status: 'paused', resumeAt });
    await save();
    if (ok) {
      await getQueue(QUEUE_NAMES.generation).add(
        'generate',
        { jobId },
        { jobId: `${jobId}-resume-${istDate(resumeAt)}`, delay: resumeAt.getTime() - Date.now() },
      );
      logger.info('[generation] job paused: daily AI budget reached', {
        jobId,
        resumeAt: resumeAt.toISOString(),
      });
    }
    return 'paused';
  };

  if (await isBudgetExhausted(s)) return pause();
  const started = await repo.transitionJob(jobId, ['queued', 'running', 'paused'], {
    status: 'running',
    startedAt: job.startedAt ?? new Date(),
    resumeAt: null,
  });
  if (!started) return 'skipped';
  await save();

  const sub = await taxonomy.getSubtopicContext(job.subtopicId);
  const grades = sub.grades;

  /** Verify one item; never throws (a failed verification goes to human review). */
  const verifyOne = async (stem: string, options: string[], keyIndex: number) => {
    try {
      const { result, usage } = await generator.verify({ stem, options, language: job.language, grades });
      const d = decideStatus(result, keyIndex, s.verifyMinConfidence);
      return {
        status: d.status,
        json: verificationJson(result, keyIndex, usage.model, PROMPT_VERSION, d.match),
      };
    } catch (err) {
      logger.warn('[generation] verification failed; item goes to review', {
        jobId,
        error: (err as Error).message,
      });
      return {
        status: 'needs_review' as const,
        json: failedVerificationJson(keyIndex, generator.provider, PROMPT_VERSION),
      };
    }
  };

  // ---- resume: questions inserted by a previous run but never verified
  for (const id of await questionbank.listByJob(jobId, 'generated')) {
    const q = await questionbank.getForVerification(id);
    if (!q) continue;
    const v = await verifyOne(q.stem, q.options, q.keyIndex);
    await questionbank.setVerification(id, v.json as unknown as Record<string, unknown>, v.status);
    if (v.status === 'needs_review') counters.flagged++;
  }

  const jobVectors: number[][] = [];
  const jobHashes = new Set<string>();
  let lowStreak = 0;

  while (counters.accepted < job.targetCount) {
    const now = await repo.findJob(jobId);
    if (!now || now.status === 'cancelled') return 'cancelled';
    if (await isBudgetExhausted(s)) return pause();

    const want = Math.min(BATCH_SIZE, job.targetCount - counters.accepted);
    const avoidStems = await questionbank.listStemsForAvoid(bucket, 30);

    let inserted = 0;
    try {
      const gen = await generator.generate({
        subject: sub.subject,
        chapter: sub.chapter,
        topic: sub.topic,
        subtopic: sub.subtopic,
        subtopicDescription: sub.description,
        grades,
        board: sub.boards.join(', ') || null,
        exam: sub.exams.join(', ') || null,
        language: job.language,
        difficulty: job.difficulty as 1 | 2 | 3,
        count: want,
        avoidStems,
      });
      counters.produced += gen.items.length + gen.rejected;
      bump(counters.rejections, 'schema', gen.rejected);
      const model = gen.usage.model || genModel();

      // 1. static checks (per item), then the batch rule
      const passed: GeneratedItem[] = [];
      for (const q of gen.items) {
        const item = toBankItem(q, bucket, model);
        const check = staticChecks(item, s.bannedPhrases);
        if (check.ok) passed.push(item);
        else bump(counters.rejections, check.errors[0]!.rule);
      }
      const shuffled = batchChecks(passed, opts.random).items;

      // 2. exact duplicates (same hash as insertGeneratedBatch computes), before paying for AI
      const unique: GeneratedItem[] = [];
      for (const item of shuffled) {
        const hash = contentHash(
          sanitizeMd(item.stem),
          item.options.map((o) => sanitizeMd(o.content)),
        );
        if (jobHashes.has(hash) || (await questionbank.findByHash(hash))) {
          bump(counters.rejections, 'exact_dup');
          continue;
        }
        jobHashes.add(hash);
        unique.push(item);
      }

      // 3. near duplicates: one embed call, then the bank and this job's earlier items
      const kept: { item: GeneratedItem; vector: number[] }[] = [];
      if (unique.length) {
        const { vectors } = await generator.embed(
          unique.map((it) =>
            embeddingText(
              it.stem,
              it.options.map((o) => o.content),
            ),
          ),
        );
        for (const [i, item] of unique.entries()) {
          const v = vectors[i]!;
          const nearJob = jobVectors.some((w) => cosine(v, w) >= s.dedupeSimilarity);
          const nearBank = nearJob
            ? []
            : await questionbank.findNearDuplicates(bucket, v, s.dedupeSimilarity);
          if (nearJob || nearBank.length) {
            bump(counters.rejections, 'near_dup');
            continue;
          }
          jobVectors.push(v);
          kept.push({ item, vector: v });
        }
      }

      // 4. independent solve (never sees the key), 5 at a time
      const verdicts = await mapLimit(kept, VERIFY_CONCURRENCY, ({ item }) =>
        verifyOne(
          item.stem,
          item.options.map((o) => o.content),
          keyIndexOf(item),
        ),
      );

      // 5. insert as `generated` (one transaction), then embedding + verification per question
      if (kept.length) {
        const res = await questionbank.insertGeneratedBatch(
          ctx,
          jobId,
          kept.map((k) => k.item),
        );
        bump(counters.rejections, 'exact_dup', res.skippedDuplicates.length);
        for (const { index, id } of res.inserted) {
          await questionbank.setEmbedding(id, kept[index]!.vector);
          const v = verdicts[index]! as { status: 'auto_verified' | 'needs_review'; json: VerificationJson };
          await questionbank.setVerification(id, v.json as unknown as Record<string, unknown>, v.status);
          if (v.status === 'needs_review') counters.flagged++;
        }
        inserted = res.inserted.length;
        counters.accepted += inserted;
      }
    } catch (err) {
      if (!(err instanceof AiError && err.kind === 'blocked')) throw err;
      bump(counters.rejections, 'blocked'); // safety block: count it, carry on
    }

    await save();
    await refreshLock(bucket, jobId);
    lowStreak = inserted < SATURATION_MIN_NEW ? lowStreak + 1 : 0;
    if (lowStreak >= SATURATION_BATCHES) break; // bank saturation
  }

  const outcome: Outcome = counters.accepted >= job.targetCount ? 'completed' : 'partially_completed';
  await repo.transitionJob(jobId, ['running'], { status: outcome, finishedAt: new Date() });
  await save();
  await releaseLock(bucket, jobId);
  await invalidatePoolCache(bucket);
  return outcome;
};

/** Mark a job failed (no raw provider errors for users; details go to the log). */
export const failJob = async (jobId: string, message: string) => {
  const job = await repo.findJob(jobId);
  if (!job) return;
  await repo.transitionJob(jobId, ['queued', 'running', 'paused'], {
    status: 'failed',
    error: message,
    finishedAt: new Date(),
  });
  const bucket = { subtopicId: job.subtopicId, language: job.language, difficulty: job.difficulty };
  await releaseLock(bucket, jobId);
  await invalidatePoolCache(bucket);
  const fresh = await repo.findJob(jobId);
  if (fresh) await publishProgress(toJobDto(fresh));
};

/**
 * BullMQ processor. Unexpected errors are rethrown so BullMQ retries (the run resumes from the
 * committed counters); on the last attempt, or for a fatal AI error, the job is marked failed.
 */
export const generationProcessor = async (bj: Job<{ jobId: string }>) => {
  const { jobId } = bj.data;
  try {
    return await runGenerationJob(jobId);
  } catch (err) {
    const fatal = err instanceof AiError && err.kind === 'fatal';
    const last = fatal || bj.attemptsMade + 1 >= (bj.opts.attempts ?? 1);
    logger.error('[generation] job error', {
      jobId,
      attempt: bj.attemptsMade + 1,
      fatal,
      error: (err as Error).message,
    });
    if (!last) throw err;
    await failJob(
      jobId,
      fatal
        ? 'The AI service is not configured or rejected the request.'
        : 'Generation failed. Please try again.',
    );
    return 'failed';
  }
};
