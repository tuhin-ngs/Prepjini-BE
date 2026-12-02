import type { VerificationResult } from '../../ai';

/**
 * Independent-solve decision (spec §6.6, US-2.4). auto_verified only when the verifier's own
 * answer equals the key, with confidence ≥ VERIFY_MIN_CONFIDENCE, and no blocking issue.
 * `out_of_syllabus` / `language_error` are shown to reviewers but do not block (spec; AI-plan §11).
 */
export const BLOCKING_ISSUES = [
  'multiple_correct',
  'ambiguous',
  'factually_wrong',
  'no_correct_option',
] as const;

export type VerifiedStatus = 'auto_verified' | 'needs_review';

export interface VerificationJson {
  model: string;
  promptVersion: string;
  chosenIndex: number | null;
  keyIndex: number;
  match: boolean;
  confidence: number;
  issues: string[];
  checkedAt: string;
  /** Present when a near-duplicate exists (authored questions; a warning, not a block). */
  nearDuplicates?: { id: string; similarity: number }[];
}

export const decideStatus = (
  result: VerificationResult,
  keyIndex: number,
  minConfidence: number,
): { status: VerifiedStatus; match: boolean } => {
  const match = result.chosenIndex !== null && result.chosenIndex === keyIndex;
  const blocked = result.issues.some((i) => (BLOCKING_ISSUES as readonly string[]).includes(i));
  return {
    status: match && result.confidence >= minConfidence && !blocked ? 'auto_verified' : 'needs_review',
    match,
  };
};

/** The JSON stored in questions.verification and shown in the review workspace (spec §6.6). */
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

/** Verification could not run (timeout, safety block, bad output): human review, item kept. */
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
