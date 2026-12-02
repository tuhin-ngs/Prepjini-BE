import type { VerificationResult } from '../../ai';

/**
 * Independent-solve decision (spec §6.6, US-2.4). auto_verified only when the verifier's own
 * answer equals the key, with confidence ≥ VERIFY_MIN_CONFIDENCE, and no blocking issue.
 * `out_of_syllabus` / `language_error` are shown to reviewers but do not block (spec; AI-plan §11).
 *
 * How it fits: after a question is generated (or authored by a teacher), a second AI call
 * ("verifier") solves it independently and reports any problems it sees. processors/generate.ts and
 * processors/verify.ts use the helpers below to pick the question's status and build the
 * verification JSON that is saved on the question.
 */

/**
 * Issues that always send a question to human review, even if the verifier's answer matches:
 * - multiple_correct: more than one option is right;
 * - ambiguous: the question can be read in more than one way;
 * - factually_wrong: the content is incorrect;
 * - no_correct_option: none of the options is right.
 * Any other issue (e.g. out_of_syllabus, language_error) is non-blocking: it is stored and shown to
 * reviewers, but on its own does not stop auto_verified.
 */
export const BLOCKING_ISSUES = [
  'multiple_correct',
  'ambiguous',
  'factually_wrong',
  'no_correct_option',
] as const;

/** Status a question gets after verification: auto-approved, or queued for a human reviewer. */
export type VerifiedStatus = 'auto_verified' | 'needs_review';

/** The JSON stored in questions.verification. */
export interface VerificationJson {
  /** Verifier model id. */
  model: string;
  /** Version of the verify prompt used. */
  promptVersion: string;
  /** Option index (0–3) the verifier chose, or null if it did not choose one. */
  chosenIndex: number | null;
  /** Index (0–3) of the option marked correct in the question (the key). */
  keyIndex: number;
  /** true when chosenIndex === keyIndex. */
  match: boolean;
  /** Verifier's confidence, 0–1. */
  confidence: number;
  /** Issue codes the verifier reported (see BLOCKING_ISSUES), or ['verification_failed']. */
  issues: string[];
  /** When the check ran (ISO date-time). */
  checkedAt: string;
  /** Present when a near-duplicate exists (authored questions; a warning, not a block). */
  nearDuplicates?: { id: string; similarity: number }[];
}

/**
 * Decide the status of a question from the verifier's result.
 *
 * @param result        The verifier's answer: chosenIndex, confidence and issues.
 * @param keyIndex      Index of the option marked correct.
 * @param minConfidence VERIFY_MIN_CONFIDENCE setting (default 0.7).
 * @returns `{ status, match }`.
 *
 * Steps:
 * 1. match = the verifier picked an option AND it is the key.
 * 2. blocked = at least one reported issue is in BLOCKING_ISSUES (non-blocking issues are ignored here).
 * 3. auto_verified only if all three hold: match, confidence ≥ minConfidence, not blocked.
 *    Anything else → needs_review (a human checks it).
 */
export const decideStatus = (
  result: VerificationResult,
  keyIndex: number,
  minConfidence: number,
): { status: VerifiedStatus; match: boolean } => {
  // 1.
  const match = result.chosenIndex !== null && result.chosenIndex === keyIndex;
  // 2.
  const blocked = result.issues.some((i) => (BLOCKING_ISSUES as readonly string[]).includes(i));
  // 3.
  return {
    status: match && result.confidence >= minConfidence && !blocked ? 'auto_verified' : 'needs_review',
    match,
  };
};

/**
 * The JSON stored in questions.verification and shown in the review workspace (spec §6.6).
 * Copies the verifier's result and adds model, prompt version, key, match and the current time.
 */
export const verificationJson = (
  result: VerificationResult,
  keyIndex: number,
  model: string,
  promptVersion: string,
  match: boolean,
): VerificationJson => ({
  model,
  promptVersion,
  chosenIndex: result.chosenIndex,
  keyIndex,
  match,
  confidence: result.confidence,
  issues: result.issues,
  checkedAt: new Date().toISOString(),
});

/**
 * Verification could not run (timeout, safety block, bad output): human review, item kept.
 * A generated question is already paid for, so it is not thrown away; instead it is saved with this JSON
 * (no choice, confidence 0, issue 'verification_failed') and status needs_review.
 */
export const failedVerificationJson = (
  keyIndex: number,
  model: string,
  promptVersion: string,
): VerificationJson => ({
  model,
  promptVersion,
  chosenIndex: null,
  keyIndex,
  match: false,
  confidence: 0,
  issues: ['verification_failed'],
  checkedAt: new Date().toISOString(),
});
