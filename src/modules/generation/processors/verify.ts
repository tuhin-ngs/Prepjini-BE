import type { Job } from 'bullmq';
import { logger } from '../../../config/logger';
import { AiError, embeddingText, PROMPT_VERSION, type FakeOptions } from '../../../ai';
import type { RetryOptions } from '../../../ai/retry';
import type { AiProvider } from '../../../shared/enums';
import * as identity from '../../identity/service';
import * as questionbank from '../../questionbank/service';
import * as taxonomy from '../../taxonomy/service';
import { createMeteredGenerator } from '../ledger';
import { getSettings } from '../settings';
import { decideStatus, failedVerificationJson, verificationJson, type VerificationJson } from '../verify';

/**
 * Verification for teacher-authored and imported questions (AI-plan S2 item 4):
 * embed → near-duplicate WARNING (stored, shown to reviewers, not blocking) → independent solve
 * → questionbank.setVerification (generated → auto_verified / needs_review).
 */
export interface VerifyRunOptions {
  provider?: AiProvider;
  fake?: FakeOptions;
  retry?: RetryOptions;
  /** Last BullMQ attempt: store a failed verification instead of throwing. */
  lastAttempt?: boolean;
}

export const runVerification = async (questionId: string, opts: VerifyRunOptions = {}) => {
  const q = await questionbank.getForVerification(questionId);
  if (!q || q.keyIndex < 0) return 'skipped';
  const s = await getSettings();
  const tenantId = q.ownerTenantId ?? (await identity.platformTenantId());
  const { generator } = createMeteredGenerator(
    { tenantId, userId: q.createdBy, jobId: null },
    { provider: opts.provider, fake: opts.fake, retry: opts.retry },
  );
  const sub = await taxonomy.getSubtopicContext(q.subtopicId);

  let json: VerificationJson;
  let status: 'auto_verified' | 'needs_review';
  try {
    const { vectors } = await generator.embed([embeddingText(q.stem, q.options)]);
    await questionbank.setEmbedding(q.id, vectors[0]!);
    const near = await questionbank.findNearDuplicates(q, vectors[0]!, s.dedupeSimilarity, {
      limit: 3,
      excludeId: q.id,
    });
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
    if (retryable && !opts.lastAttempt) throw err;
    logger.warn('[verification] failed; question goes to review', {
      questionId,
      error: (err as Error).message,
    });
    json = failedVerificationJson(q.keyIndex, generator.provider, PROMPT_VERSION);
    status = 'needs_review';
  }
  await questionbank.setVerification(q.id, json as unknown as Record<string, unknown>, status);
  return status;
};

export const verificationProcessor = (bj: Job<{ questionId: string }>) =>
  runVerification(bj.data.questionId, { lastAttempt: bj.attemptsMade + 1 >= (bj.opts.attempts ?? 1) });
