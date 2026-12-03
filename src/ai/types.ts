import type { AiProvider, AiPurpose, BloomLevel, Language } from '../shared/enums';

/**
 * Shared types of the AI provider layer (spec §6.3).
 *
 * Where this sits: the generation module (jobs, processors, authoring checks) talks to the AI
 * layer ONLY through the `QuestionGenerator` interface below. `createGenerator()` in index.ts
 * returns a concrete provider (gemini / ollama / fake), but callers never import a provider SDK.
 * That keeps business logic provider-agnostic and lets tests swap in the FakeGenerator.
 *
 * One deviation from the spec (AI-plan §10): a subtopic has a list of grades
 * (`grades: number[]`, e.g. [9, 10]) instead of one `grade`.
 */

/** Everything the generator needs to write one batch of questions for one "bucket". */
export interface GenerationSpec {
  /** Subject name, e.g. "Mathematics". Goes into the prompt's DATA block. */
  subject: string;
  /** Chapter name from the syllabus taxonomy. */
  chapter: string;
  /** Topic name (child of the chapter). */
  topic: string;
  /** Subtopic name (child of the topic). Questions must stay inside this subtopic. */
  subtopic: string;
  /** Learning objective from the taxonomy (optional; shown as "(not given)" when missing). */
  subtopicDescription?: string | null;
  /** School grades the subtopic belongs to, e.g. [9, 10]. Used for level and language tone. */
  grades: number[];
  /** Exam board, e.g. "CBSE" (optional). */
  board?: string | null;
  /** Target exam, if any (optional). */
  exam?: string | null;
  /** Language the questions must be written in ('en' | 'hi' | 'sa'). */
  language: Language;
  /** 1 = easy, 2 = medium, 3 = hard (definitions are in the system prompt). */
  difficulty: 1 | 2 | 3;
  /** How many questions to write. Max 10 per call (enforced in BaseGenerator.generate); jobs loop in batches. */
  count: number;
  /** Up to 30 existing stems in this bucket, shown to the model so it avoids writing duplicates. */
  avoidStems: string[];
  /**
   * Optional live progress while the model writes (only streaming providers call it, e.g. Ollama;
   * at most every few seconds). Not part of the prompt.
   */
  onProgress?: (p: GenerationProgress) => void;
}

/** Live progress of one streaming generate call. */
export interface GenerationProgress {
  /** Answer tokens received so far. */
  tokens: number;
  /** Hidden "thinking" tokens received so far (thinking models only). */
  thinkingTokens: number;
  /** Time since the request was sent, in ms. */
  elapsedMs: number;
}

/** One question as written by the model, after it passed schema validation (spec Appendix B.1). */
export interface GeneratedQuestion {
  /** The question text (may contain LaTeX between $...$). */
  stem: string;
  /** The answer choices. Exactly 4. */
  options: string[];
  /** Index (0..3) into `options` of the option the model says is correct (the "key"). */
  correctIndex: number;
  /** Step-by-step reasoning for the correct answer, in the question's language. */
  explanation: string;
  /** One short reason per option saying why it is right or wrong. Exactly 4, aligned with `options`. */
  distractorRationales: string[];
  /** Bloom's taxonomy level of the question (remember / understand / apply / analyse / evaluate). */
  bloomLevel: BloomLevel;
  /** Free-form tags from the model (max 5; empty list when the model sends none). */
  tags: string[];
}

/**
 * What the verifier sees: only the question and its options, never the key or the explanation
 * (US-2.4). This way the verifier really solves the question instead of just agreeing with the key.
 */
export interface VerifyInput {
  /** The question text. */
  stem: string;
  /** The 4 options, in display order. */
  options: string[];
  /** Language the question is written in. */
  language: Language;
  /** Grades of the subtopic, so the verifier judges the right level. */
  grades: number[];
}

/** The verifier's answer to one question (spec Appendix B.2). */
export interface VerificationResult {
  /** The model's own answer (0..3), solved WITHOUT seeing the key; null = no option is correct. */
  chosenIndex: number | null;
  /** How sure the model is, from 0 (guess) to 1 (certain). */
  confidence: number;
  /** Problems found, e.g. 'ambiguous', 'multiple_correct', 'out_of_syllabus'. Empty = none. */
  issues: string[];
}

/** Token usage and timing of one provider call; used for cost and the usage ledger. */
export interface UsageInfo {
  /** The exact model id that answered (from config), e.g. a Gemini model name or "fake-generate". */
  model: string;
  /** Prompt tokens sent to the model. */
  inputTokens: number;
  /** Tokens the model produced. Includes thinking tokens (they are billed as output). */
  outputTokens: number;
  /** Wall-clock time of the call, in milliseconds. */
  latencyMs: number;
}

/**
 * The one interface business code uses to talk to any AI provider.
 * Every method validates the model output and retries according to the retry policy, so
 * callers get either clean data or an AiError.
 */
export interface QuestionGenerator {
  /** Which provider this is ('gemini' | 'ollama' | 'fake'); copied into every AttemptRecord. */
  readonly provider: AiProvider;
  /**
   * Write `spec.count` questions. `items` holds the questions that passed validation;
   * `rejected` counts the ones the model returned but that had a bad shape and were dropped.
   */
  generate(spec: GenerationSpec): Promise<{ items: GeneratedQuestion[]; rejected: number; usage: UsageInfo }>;
  /** Independently solve one question (without the key) and report any issues. */
  verify(q: VerifyInput): Promise<{ result: VerificationResult; usage: UsageInfo }>;
  /** Turn each text into a vector (length EMBEDDING_DIM), in the same order as `texts`. */
  embed(texts: string[]): Promise<{ vectors: number[][]; usage: UsageInfo }>;
}

/**
 * One provider call attempt, reported for the ai_usage_ledger table. EVERY attempt is reported,
 * including failed ones and retries, because the provider may still bill us for them.
 */
export interface AttemptRecord {
  /** Provider that made the call. */
  provider: AiProvider;
  /** What the call was for: 'generate' | 'verify' | 'embed'. */
  purpose: AiPurpose;
  /** Model id used (or 'unknown' if it could not be read from config). */
  model: string;
  /** Prompt tokens (0 when the provider never answered). */
  inputTokens: number;
  /** Output tokens incl. thinking tokens (0 when the provider never answered). */
  outputTokens: number;
  /** Time spent on this attempt, in milliseconds. */
  latencyMs: number;
  /** true = the attempt produced a valid result; false = it threw (network, schema, block, ...). */
  success: boolean;
}

/**
 * Callback that receives every AttemptRecord. The generation module passes one that writes
 * a row to ai_usage_ledger. It may be async; errors in it are logged, never thrown (see base.ts).
 */
export type AttemptObserver = (attempt: AttemptRecord) => void | Promise<void>;
