import type { Job } from 'bullmq';
import { logger } from '../../../config/logger';
import { AiError, embeddingText, PROMPT_VERSION, type FakeOptions } from '../../../ai';
import type { RetryOptions } from '../../../ai/retry';
import type { AiProvider } from '../../../shared/enums';
import * as identity from '../../identity/service';
import * as questionbank from '../../questionbank/service';
import * as taxonomy from '../../taxonomy/service';
import { createMeteredGenerator } from '../ledger';
import { createPipelineTrace, describeModels, fmtUsd } from '../pipelineLog';
import { getSettings } from '../settings';
import { decideStatus, failedVerificationJson, verificationJson, type VerificationJson } from '../verify';

/**
 * Verification for teacher-authored and imported questions (AI-plan S2 item 4):
 * embed → near-duplicate WARNING (stored, shown to reviewers, not blocking) → independent solve
 * → questionbank.setVerification (generated → auto_verified / needs_review).
 * Runs on the `verification` queue (enqueueVerification in ../service.ts), or inline when
 * AI_VERIFY_INLINE is set.
 */

/** Options for runVerification: provider/fake/retry are test hooks. */
export interface VerifyRunOptions {
  provider?: AiProvider;
  fake?: FakeOptions;
  retry?: RetryOptions;
  /** Last BullMQ attempt: store a failed verification instead of throwing. */
  lastAttempt?: boolean;
}

/**
 * Verify one question. Input: question id (+ options). Output: the new status
 * ('auto_verified' | 'needs_review'), or 'skipped' if the question is gone or has no correct
 * option (keyIndex -1).
 *
 * Walkthrough:
 *  1. Load what the verifier needs. AI cost is metered to the question's tenant, or to the
 *     platform tenant for shared-bank questions (ownerTenantId null). jobId is null (no job).
 *  2. Embed stem + options and store the embedding (used later for similar / near-dup lookups).
 *  3. Look for up to 3 near duplicates (cosine ≥ dedupeSimilarity, itself excluded). Unlike
 *     generation this does NOT block: the matches are stored in the verification JSON as a
 *     warning for the reviewer.
 *  4. Independent solve (the model gets stem + options, not the key); decideStatus compares.
 *  5. Errors: a retryable error (transient AI error, or any non-AI error) is rethrown so BullMQ
 *     retries, unless this is the last attempt. A non-transient AI error, or the last attempt,
 *     stores a "failed verification" and sends the question to human review instead.
 *  6. setVerification writes the JSON and moves the status.
 */
export const runVerification = async (questionId: string, opts: VerifyRunOptions = {}) => {
  const q = await questionbank.getForVerification(questionId);
  if (!q || q.keyIndex < 0) return 'skipped';
  const s = await getSettings();
  const tenantId = q.ownerTenantId ?? (await identity.platformTenantId());
  const trace = createPipelineTrace('verification', questionId);
  const { generator, totals } = createMeteredGenerator(
    { tenantId, userId: q.createdBy, jobId: null },
    { provider: opts.provider, fake: opts.fake, retry: opts.retry },
    trace.enabled ? (a) => trace.ai(a) : undefined,
  );
  const sub = await taxonomy.getSubtopicContext(q.subtopicId);
  if (trace.enabled) {
    const m = describeModels(generator.provider);
    trace.header([
      `provider=${generator.provider}  verify=${m.verify}  embed=${m.embed}`,
      `${sub.subject} › ${sub.chapter} › ${sub.topic} › ${sub.subtopic}`,
      `language=${q.language}  grades=${sub.grades.join(',') || '-'}  lastAttempt=${opts.lastAttempt ? 'yes' : 'no'}`,
    ]);
  }

  let json: VerificationJson;
  let status: 'auto_verified' | 'needs_review';
  try {
    const { vectors } = await generator.embed([embeddingText(q.stem, q.options)]);
    await questionbank.setEmbedding(q.id, vectors[0]!);
    const near = await questionbank.findNearDuplicates(q, vectors[0]!, s.dedupeSimilarity, {
      limit: 3,
      excludeId: q.id,
    });
    trace.step(
      'near-dup',
      near.length
        ? `⚑ ${near.length} similar question(s) (warning only): ${near.map((n) => `${n.id.slice(0, 8)}@${n.similarity.toFixed(3)}`).join(', ')}`
        : 'none above threshold',
    );
    const { result, usage } = await generator.verify({
      stem: q.stem,
      options: q.options,
      language: q.language,
      grades: sub.grades,
    });
    const d = decideStatus(result, q.keyIndex, s.verifyMinConfidence);
    json = verificationJson(result, q.keyIndex, usage.model, PROMPT_VERSION, d.match);
    if (near.length) json.nearDuplicates = near;
    status = d.status;
  } catch (err) {
    const retryable = err instanceof AiError ? err.kind === 'transient' : true;
    if (retryable && !opts.lastAttempt) {
      trace.event('✗', `ERROR: ${(err as Error).message}; BullMQ will retry`);
      trace.summary('retrying', [
        `ai calls=${totals.calls} failed=${totals.failedCalls} cost=${fmtUsd(totals.costUsdMicros)}`,
      ]);
      throw err;
    }
    logger.warn('[verification] failed; question goes to review', {
      questionId,
      error: (err as Error).message,
    });
    trace.event('⚑', `verification failed (${(err as Error).message}) → needs_review`);
    json = failedVerificationJson(q.keyIndex, generator.provider, PROMPT_VERSION);
    status = 'needs_review';
  }
  await questionbank.setVerification(q.id, json as unknown as Record<string, unknown>, status);
  trace.verdict('Q', q.stem, json, status);
  trace.summary(status, [
    `ai calls=${totals.calls} failed=${totals.failedCalls} cost=${fmtUsd(totals.costUsdMicros)}`,
  ]);
  return status;
};

/**
 * BullMQ processor for the `verification` queue. lastAttempt = this attempt (attemptsMade + 1)
 * has reached the job's `attempts` option (default 1), so runVerification stops throwing and
 * stores a failed verification instead of letting the job end in BullMQ's failed list.
 */
export const verificationProcessor = (bj: Job<{ questionId: string }>) =>
  runVerification(bj.data.questionId, { lastAttempt: bj.attemptsMade + 1 >= (bj.opts.attempts ?? 1) });
