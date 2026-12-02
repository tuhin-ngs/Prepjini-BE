import { logger } from '../../config/logger';
import type { Language } from '../../shared/enums';
// questionbank/service also imports this module (a cycle). Safe: only a namespace object is
// imported and its functions are called at runtime, never while modules are still loading.
import * as questionbank from '../questionbank/service';

/**
 * Generation module: exported service (AI-plan §4 item 8).
 *
 * OWNER: AI developer. The BE wrote these STUBS in S1 so the question bank works end to end.
 * Replace the bodies, keep the signatures (the question bank calls them).
 */
export { staticChecks, DEFAULT_BANNED_PHRASES, type CheckItem, type CheckResult } from './staticChecks';

/** One subtopic + language + difficulty: the unit pools and generation work on. */
export interface Bucket {
  subtopicId: string;
  language: Language;
  difficulty: number;
}

/**
 * Queue embed + near-duplicate check + AI verification for a teacher-authored/imported question
 * (AI-plan S2 item 4). It must end by calling questionbank.setVerification().
 *
 * STUB: no verifier yet, so the question goes straight to needs_review (content admins can
 * approve it; teachers cannot). Never throws: a failed enqueue must not fail the save.
 */
export const enqueueVerification = async (questionId: string): Promise<void> => {
  try {
    await questionbank.setVerification(
      questionId,
      { skipped: true, reason: 'AI verification is not available yet', checkedAt: new Date().toISOString() },
      'needs_review',
    );
  } catch (err) {
    logger.error('[generation] enqueueVerification stub failed', {
      questionId,
      error: (err as Error).message,
    });
  }
};

/** Drop cached pool counts for a bucket after publish/retire/restore (spec §6.4 pool cache). STUB: no cache yet. */
export const invalidatePoolCache = async (bucket: Bucket): Promise<void> => {
  logger.debug('[generation] invalidatePoolCache (stub)', { ...bucket });
};
