import type { GeneratedQuestion } from '../../ai';
import type { BucketKey, GeneratedItem } from '../questionbank/service';

/**
 * Converts AI output into the question bank's shape (AI-plan §4 S0–S1 item 5).
 * Used by processors/generate.ts right after the model's JSON passes the zod schema, before
 * staticChecks() and batchChecks().
 */

/**
 * Models often prefix options/rationales with their own label: "(A) 50 m", "B) …", "c. …".
 * The FE shows its own letters (and shuffles options per student), so strip them.
 * Only A–D followed by ")", "." or ":" and a space count as a label.
 *
 * Regex, piece by piece:
 * - `^\s*`        start of the text, then any leading spaces
 * - `\(?`         an optional opening bracket "("
 * - `([A-Da-d])`  one letter A, B, C or D (upper or lower case)
 * - `[).:]`       then ")" or "." or ":"
 * - `\s+`         then at least one space (so "A.B. Roy" or "a:b" stays untouched)
 * Examples: "(A) 50 m" → "50 m", "b. 12" → "12", "c: x" → "x", "E) foo" → unchanged.
 */
const OPTION_LABEL = /^\s*\(?([A-Da-d])[).:]\s+/;
/** Remove one leading "A)"-style label (see OPTION_LABEL) and trim spaces from both ends. */
export const stripOptionLabel = (s: string) => s.replace(OPTION_LABEL, '').trim();

/**
 * Convert the model's shape `{options[], correctIndex, distractorRationales[]}` into the
 * question bank's shape `{options: [{content, isCorrect, rationale}]}`. The bank shape is what
 * staticChecks(), batchChecks() and questionbank.insertGeneratedBatch() take, and it keeps
 * each rationale attached to its option through any reshuffle.
 *
 * @param q       One question as returned by the model (already schema-validated).
 * @param bucket  The bucket (subtopic + language + difficulty) the job is filling.
 * @param aiModel Model id that produced it (stored on the question).
 * @returns A GeneratedItem ready for the checks and the bank insert.
 *
 * Notes: stem/explanation are trimmed; option labels are stripped from options and rationales;
 * a missing rationale becomes null; only the first 5 tags are kept.
 */
export const toBankItem = (q: GeneratedQuestion, bucket: BucketKey, aiModel: string): GeneratedItem => ({
  subtopicId: bucket.subtopicId,
  language: bucket.language,
  difficulty: bucket.difficulty,
  stem: q.stem.trim(),
  explanation: q.explanation.trim(),
  // Option i keeps rationale i, and is correct only when i === correctIndex.
  options: q.options.map((content, i) => ({
    content: stripOptionLabel(content),
    isCorrect: i === q.correctIndex,
    rationale: q.distractorRationales[i] === undefined ? null : stripOptionLabel(q.distractorRationales[i]!),
  })),
  bloomLevel: q.bloomLevel,
  tags: q.tags.slice(0, 5),
  aiModel,
});

/** Index (0–3) of the correct option in a bank item, or -1 if no option is marked correct. */
export const keyIndexOf = (item: Pick<GeneratedItem, 'options'>) =>
  item.options.findIndex((o) => o.isCorrect);
