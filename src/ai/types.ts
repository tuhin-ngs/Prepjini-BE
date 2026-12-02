import type { AiProvider, AiPurpose, BloomLevel, Language } from '../shared/enums';

/**
 * Provider adapter types (spec §6.3). One deviation (AI-plan §10): a subtopic has a list of
 * grades (`grades: number[]`, e.g. [9, 10]) instead of one `grade`.
 * Business logic depends ONLY on QuestionGenerator, never on a provider SDK.
 */

export interface GenerationSpec {
  subject: string;
  chapter: string;
  topic: string;
  subtopic: string;
  /** Learning objective from the taxonomy. */
  subtopicDescription?: string | null;
  grades: number[];
  board?: string | null;
  exam?: string | null;
  language: Language;
  difficulty: 1 | 2 | 3;
  /** Max 10 per call; jobs loop in batches. */
  count: number;
  /** Up to 30 existing stems in this bucket, to reduce duplicates. */
  avoidStems: string[];
}

export interface GeneratedQuestion {
  stem: string;
  /** Exactly 4. */
  options: string[];
  correctIndex: number;
  explanation: string;
  /** Exactly 4, aligned with `options`. */
  distractorRationales: string[];
  bloomLevel: BloomLevel;
  tags: string[];
}

/** What the verifier sees: never the key or the explanation (US-2.4). */
export interface VerifyInput {
  stem: string;
  options: string[];
  language: Language;
  grades: number[];
}

export interface VerificationResult {
  /** The model's own answer, solved WITHOUT seeing the key; null = no option is correct. */
  chosenIndex: number | null;
  /** 0..1 */
  confidence: number;
  /** e.g. 'ambiguous', 'multiple_correct', 'out_of_syllabus' */
  issues: string[];
}

export interface UsageInfo {
  model: string;
  inputTokens: number;
  /** Includes thinking tokens (billed as output). */
  outputTokens: number;
  latencyMs: number;
}

export interface QuestionGenerator {
  readonly provider: AiProvider;
  generate(spec: GenerationSpec): Promise<{ items: GeneratedQuestion[]; rejected: number; usage: UsageInfo }>;
  verify(q: VerifyInput): Promise<{ result: VerificationResult; usage: UsageInfo }>;
  embed(texts: string[]): Promise<{ vectors: number[][]; usage: UsageInfo }>;
}

/** One provider call attempt, reported for the ai_usage_ledger (every attempt, incl. failures). */
export interface AttemptRecord {
  provider: AiProvider;
  purpose: AiPurpose;
  model: string;
  inputTokens: number;
  outputTokens: number;
  latencyMs: number;
  success: boolean;
}

export type AttemptObserver = (attempt: AttemptRecord) => void | Promise<void>;
