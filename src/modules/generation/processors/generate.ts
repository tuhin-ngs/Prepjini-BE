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

/** Questions asked from the model per batch (fewer for the last batch if fewer are missing). */
const BATCH_SIZE = 10;
/** Verification calls running at the same time (keeps provider rate limits happy). */
const VERIFY_CONCURRENCY = 5;
/** Saturation: stop after this many batches IN A ROW that each added too few new questions... */
const SATURATION_BATCHES = 3;
/** ...where "too few" means fewer than this many inserted. The bank likely has no room left. */
const SATURATION_MIN_NEW = 3;

/** Test / script hooks. Normal worker runs pass nothing and use the configured provider. */
export interface RunOptions {
  provider?: AiProvider;
  fake?: FakeOptions;
  retry?: RetryOptions;
  /** Random source for the batch reshuffle (tests). */
  random?: () => number;
}

/**
 * Run fn over items, at most `limit` at a time, keeping order.
 * Starts `limit` small workers; each one takes the next unclaimed index until none are left.
 * (JS is single-threaded, so `next++` cannot be claimed twice.) out[i] is fn's result for
 * items[i]. If any fn rejects, the whole call rejects.
 */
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

/** Add `by` (default 1) to counts[reason]; zero/negative is ignored so no empty keys appear. */
const bump = (counts: Record<string, number>, reason: string, by = 1) => {
  if (by > 0) counts[reason] = (counts[reason] ?? 0) + by;
};

/** How one run of runGenerationJob ended ('skipped' = nothing to do for this run). */
type Outcome = 'completed' | 'partially_completed' | 'paused' | 'cancelled' | 'skipped';

/**
 * Run (or resume) one generation job. Input: the generation_jobs id (+ test options).
 * Output: the Outcome. Throws on unexpected errors (DB, non-blocked AI errors) so that
 * generationProcessor can let BullMQ retry; the next run resumes from the saved counters.
 *
 * Walkthrough:
 *  1. Load the job. Skip if it is gone, already finished, or paused with resumeAt in the future
 *     (an early duplicate of the delayed resume job).
 *  2. Set up: settings, bucket, a system ctx for the requester's tenant, and a metered AI
 *     generator (every AI call is written to the usage ledger; `totals` = cost of THIS run).
 *     Counters start from the values saved on the row, so a resumed run continues from there.
 *  3. Budget used up → pause() (status `paused`, resumeAt = next IST midnight, plus a delayed
 *     BullMQ job that wakes it then). Otherwise move the job to `running`.
 *  4. Crash recovery: questions this job inserted earlier but never verified (still
 *     `generated`) are verified now.
 *  5. Loop in batches until accepted ≥ target. Before each batch: stop if cancelled, pause if
 *     the budget is used up. Each batch: generate → (zod in the generator) → map → static
 *     checks → batch rule → exact-dup pre-check → one embed call → near-dup check → verify
 *     (5 at a time) → insert as `generated` → store embedding + verification.
 *     After each batch: save counters (resumable), refresh the bucket lock, check saturation.
 *  6. Finish: `completed` if the target was reached, else `partially_completed` (saturation);
 *     save, release the lock, clear the pool cache so requests see the new questions.
 */
export const runGenerationJob = async (jobId: string, opts: RunOptions = {}): Promise<Outcome> => {
  // ---- 1. load + skip rules
  const job = await repo.findJob(jobId);
  if (!job || !['queued', 'running', 'paused'].includes(job.status)) return 'skipped';
  if (job.status === 'paused' && job.resumeAt && job.resumeAt.getTime() > Date.now()) return 'skipped';

  // ---- 2. setup
  const s = await getSettings();
  const bucket: Bucket = { subtopicId: job.subtopicId, language: job.language, difficulty: job.difficulty };
  const ctx = systemCtx(job.tenantId, job.requestedBy);
  const { generator, totals } = createMeteredGenerator(
    { tenantId: job.tenantId, userId: job.requestedBy, jobId },
    { provider: opts.provider, fake: opts.fake, retry: opts.retry },
  );
  const genModel = () => generator.provider; // provider name for aiModel fallback
  // Running totals, starting from what earlier runs saved. baseCost = cost of earlier runs;
  // this run's cost (totals.costUsdMicros) is added on top when saving.
  const counters = {
    produced: job.producedCount,
    accepted: job.acceptedCount,
    flagged: job.flaggedCount,
    rejections: { ...(job.rejectionCounts ?? {}) } as Record<string, number>,
    baseCost: Number(job.costUsdMicros ?? 0),
  };

  /**
   * Write the counters (+ any extra fields) to the job row, then publish the fresh row to the
   * SSE channel. Called after every batch, so a crash loses at most the current batch's counts.
   * Returns the fresh row (or null if it disappeared).
   */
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

  /**
   * Daily budget reached: park the job until the next IST midnight (budget days run in IST).
   * 1. Conditionally move queued/running → paused with resumeAt. A paused job keeps the bucket
   *    slot (one_active_job_per_bucket), so new requests attach to it instead of starting another.
   * 2. Save counters.
   * 3. Only if step 1 really changed the status: add a delayed BullMQ job that runs this job
   *    again at resumeAt. Its BullMQ id contains the IST date, so it is added at most once a day.
   */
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

  // ---- 3. budget gate, then mark running (conditional: a job cancelled meanwhile is skipped)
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

  /**
   * Verify one item; never throws (a failed verification goes to human review).
   * The verifier solves the question independently: it gets stem + options but NOT the key.
   * decideStatus compares its answer and confidence with keyIndex → auto_verified or
   * needs_review. Returns { status, json } (json is stored in questions.verification).
   */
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

  // ---- 4. resume: questions inserted by a previous run but never verified
  // (the earlier run crashed between insertGeneratedBatch and setVerification)
  for (const id of await questionbank.listByJob(jobId, 'generated')) {
    const q = await questionbank.getForVerification(id);
    if (!q) continue;
    const v = await verifyOne(q.stem, q.options, q.keyIndex);
    await questionbank.setVerification(id, v.json as unknown as Record<string, unknown>, v.status);
  }
  // Rebuild accepted/flagged from the questions actually saved for this job. The job row's
  // counters are written only after a whole batch is done (step 5), so a crash between
  // "batch saved to the bank" and "counters saved" left them too low; without this the job
  // would generate up to one extra batch past its target. For a fresh job both are 0.
  // max() keeps the stored value if it is somehow higher (never count backwards).
  const saved = await questionbank.jobQuestionStats(jobId);
  counters.accepted = Math.max(counters.accepted, saved.total);
  counters.flagged = Math.max(counters.flagged, saved.flagged);

  // State for this run only: embeddings and content hashes of items kept so far (to catch
  // duplicates inside the job before they reach the DB), and the saturation streak.
  const jobVectors: number[][] = [];
  const jobHashes = new Set<string>();
  let lowStreak = 0;

  // ---- 5. batch loop
  while (counters.accepted < job.targetCount) {
    // cancel check before every batch (cancelJob only changes the row; the worker sees it here)
    const now = await repo.findJob(jobId);
    if (!now || now.status === 'cancelled') return 'cancelled';
    if (await isBudgetExhausted(s)) return pause();

    // ask for at most BATCH_SIZE, never more than still missing; up to 30 existing stems are
    // sent to the model as "do not repeat these"
    const want = Math.min(BATCH_SIZE, job.targetCount - counters.accepted);
    const avoidStems = await questionbank.listStemsForAvoid(bucket, 30);

    let inserted = 0;
    try {
      // 0. generate; the generator validates the model's JSON (zod) and reports how many
      //    items it had to drop as `rejected` (counted under 'schema')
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

      // 1. map each item to the bank shape, run static checks (per item; a failure is counted
      //    under its first rule), then the batch rule (may reshuffle option positions)
      const passed: GeneratedItem[] = [];
      for (const q of gen.items) {
        const item = toBankItem(q, bucket, model);
        const check = staticChecks(item, s.bannedPhrases);
        if (check.ok) passed.push(item);
        else bump(counters.rejections, check.errors[0]!.rule);
      }
      const shuffled = batchChecks(passed, opts.random).items;

      // 2. exact duplicates (same hash as insertGeneratedBatch computes), before paying for AI
      //    The text is sanitized with sanitizeMd first, exactly like the insert does; otherwise
      //    the hashes would differ and duplicates would slip through to the insert.
      //    Checked against this job's earlier items (jobHashes) and the bank (findByHash).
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
      //    One embed call for the whole batch (cheaper than one per item). An item is a near
      //    duplicate when cosine similarity ≥ dedupeSimilarity with an item kept earlier in this
      //    job (checked first, in memory) or with a live bank question in the same subtopic +
      //    language (DB query, skipped if the job check already matched).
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
      //    Verification happens BEFORE the insert; verdicts[i] belongs to kept[i].
      const verdicts = await mapLimit(kept, VERIFY_CONCURRENCY, ({ item }) =>
        verifyOne(
          item.stem,
          item.options.map((o) => o.content),
          keyIndexOf(item),
        ),
      );

      // 5. insert as `generated` (one transaction), then embedding + verification per question
      //    The insert may still skip exact duplicates (e.g. saved by someone else meanwhile);
      //    those count as 'exact_dup'. res.inserted[].index points back into `kept`, so each
      //    new id gets its own vector and verdict. setVerification moves the question from
      //    `generated` to auto_verified / needs_review. Only inserted questions count as accepted.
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
      // Only a provider SAFETY block is handled here: the whole batch is lost, counted once as
      // 'blocked', and the loop goes on (it also counts toward saturation, inserted = 0).
      // Any other error is rethrown → generationProcessor decides retry or fail.
      if (!(err instanceof AiError && err.kind === 'blocked')) throw err;
      bump(counters.rejections, 'blocked'); // safety block: count it, carry on
    }

    // after every batch: commit counters (so a crash/retry resumes from here), keep the bucket
    // lock alive, and update the saturation streak (reset by any batch with ≥ 3 new questions)
    await save();
    await refreshLock(bucket, jobId);
    lowStreak = inserted < SATURATION_MIN_NEW ? lowStreak + 1 : 0;
    if (lowStreak >= SATURATION_BATCHES) break; // bank saturation
  }

  // ---- 6. finish: conditional on `running`, so a cancel that just happened is not overwritten
  const outcome: Outcome = counters.accepted >= job.targetCount ? 'completed' : 'partially_completed';
  await repo.transitionJob(jobId, ['running'], { status: outcome, finishedAt: new Date() });
  await save();
  await releaseLock(bucket, jobId);
  await invalidatePoolCache(bucket);
  return outcome;
};

/**
 * Mark a job failed (no raw provider errors for users; details go to the log).
 * Inputs: job id and a user-safe message. Does nothing if the job row is gone.
 * Conditional transition (only from queued/running/paused), then release the bucket lock, clear
 * the pool cache and publish the final state so SSE listeners get the `end` event.
 */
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
 *
 * - `fatal` AI error (e.g. not configured / request rejected): retrying cannot help → fail now.
 * - last attempt: attemptsMade counts earlier attempts, so +1 is this one; it is compared with
 *   the job's `attempts` option (default 1 if unset).
 * - otherwise rethrow → BullMQ schedules the next attempt with its backoff.
 * Returns the run's Outcome, or 'failed' after failJob.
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
