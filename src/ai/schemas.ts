import { z } from 'zod';
import { BLOOM_LEVELS } from '../shared/enums';
import { AiError } from './errors';
import type { GeneratedQuestion, VerificationResult } from './types';

/**
 * Appendix B as (1) JSON Schema, sent to the model as the response schema, and (2) zod,
 * used to validate what comes back. Model output is untrusted: always validate (spec §15.2).
 *
 * Where this sits: providers (gemini.ts, ollama.ts) send the JSON Schemas with the request so the
 * model is pushed to answer in the right shape. BaseGenerator (base.ts) then runs the parse*
 * functions below on the raw text. Even with a response schema, models can still return broken or
 * wrong-shaped JSON, so the zod check is the real gate. Shape problems become `schema` errors,
 * which the retry policy (retry.ts) retries.
 */

// ---------- B.1 generation ----------
/** JSON Schema for ONE question (B.1). `tags` is optional; everything else is required. */
const questionJsonSchema = {
  type: 'object',
  properties: {
    stem: { type: 'string' },
    options: { type: 'array', items: { type: 'string' }, minItems: 4, maxItems: 4 },
    correctIndex: { type: 'integer', minimum: 0, maximum: 3 },
    explanation: { type: 'string' },
    distractorRationales: { type: 'array', items: { type: 'string' }, minItems: 4, maxItems: 4 },
    bloomLevel: { type: 'string', enum: [...BLOOM_LEVELS] },
    tags: { type: 'array', items: { type: 'string' }, maxItems: 5 },
  },
  required: ['stem', 'options', 'correctIndex', 'explanation', 'distractorRationales', 'bloomLevel'],
} as const;

/**
 * Response schema for a generate call: `{ "questions": [ 1..10 questions ] }`.
 * The 10 limit matches the max batch size per call (GenerationSpec.count).
 */
export const generationJsonSchema = {
  type: 'object',
  properties: {
    questions: { type: 'array', minItems: 1, maxItems: 10, items: questionJsonSchema },
  },
  required: ['questions'],
} as const;

// ---------- B.2 verification ----------
/**
 * Response schema for a verify call. `chosenIndex` may be null when the verifier thinks no
 * option is correct; `confidence` is 0..1; `issues` is a list of problem codes (may be empty).
 */
export const verificationJsonSchema = {
  type: 'object',
  properties: {
    chosenIndex: { type: ['integer', 'null'], minimum: 0, maximum: 3 },
    confidence: { type: 'number', minimum: 0, maximum: 1 },
    issues: { type: 'array', items: { type: 'string' } },
  },
  required: ['chosenIndex', 'confidence', 'issues'],
} as const;

// ---------- zod ----------
/**
 * zod check for one generated question (mirrors questionJsonSchema).
 * Stem and explanation are trimmed and must not be empty; options and rationales must be exactly 4;
 * missing `tags` becomes [].
 */
export const GeneratedQuestionSchema = z.object({
  stem: z.string().trim().min(1),
  options: z.array(z.string()).length(4),
  correctIndex: z.number().int().min(0).max(3),
  explanation: z.string().trim().min(1),
  distractorRationales: z.array(z.string()).length(4),
  bloomLevel: z.enum(BLOOM_LEVELS),
  tags: z.array(z.string()).max(5).default([]),
});

/** zod check for a verification result (mirrors verificationJsonSchema); missing `issues` becomes []. */
export const VerificationSchema = z.object({
  chosenIndex: z.number().int().min(0).max(3).nullable(),
  confidence: z.number().min(0).max(1),
  issues: z.array(z.string()).default([]),
});

/**
 * LaTeX commands whose first letter is also a JSON escape (\b \f \n \r \t). When a model writes
 * "\frac" in a JSON string with ONE backslash, JSON.parse turns "\f" into a form-feed and the
 * maths breaks. Only these whole command names are repaired (to "\\frac"), so a real newline
 * followed by ordinary text ("\nThe …") is left alone.
 *
 * Background: inside a JSON string, a backslash starts an escape. "\b" = backspace, "\f" = form
 * feed, "\n" = newline, "\r" = carriage return, "\t" = tab. To get a literal backslash the JSON must
 * contain "\\". Models often forget this for LaTeX, so "\times" silently becomes a TAB + "imes".
 * (Other commands such as "\alpha" are not a valid JSON escape at all, so they are not repaired
 * here; JSON.parse rejects them, which becomes a retryable schema error.)
 *
 * Why a fixed list of whole command names instead of "every \b \f \n \r \t"? Because a model
 * can also legitimately write "\n" to mean a newline. We only repair when the letters after the
 * backslash spell a known LaTeX command, which is very unlikely to be a newline + normal text.
 */
const LATEX_ESCAPE_COMMANDS =
  // \ne, \ni, \nu are left out on purpose: "\ne.g." / "\ni.e." are more likely a real newline.
  // (A newline followed by a word starting with "e", "i" or "u" is common in normal text, so
  // repairing those would corrupt real line breaks.)
  'beta|bar|binom|begin|boxed|bigl|bigr|big|bmod|bot|bullet|frac|forall|flat|neq|nabla|neg|notin|not|nleq|ngeq|right|rho|rangle|rfloor|rceil|rm|times|theta|tanh|tan|tau|textbf|text|therefore|tfrac|triangle|tilde|top|to';
/**
 * Matches one "lost" LaTeX backslash in raw JSON text. How the pattern works:
 * 1. `(?<!\\)`  lookbehind: the backslash must NOT be preceded by another backslash. So text that
 *    is already correctly escaped ("\\frac" in the JSON source) is left alone.
 * 2. `\\`       the single backslash itself.
 * 3. `(beta|…)` one of the command names above, captured as $1.
 * 4. `(?![A-Za-z])` lookahead: the next character must NOT be a letter, so we only match the WHOLE
 *    command name. E.g. "\to" matches in "x \to y", but "\tomorrow" is not touched because the
 *    letter "m" follows "to" (JSON.parse still reads it as a tab followed by "omorrow").
 *    The list also puts longer names before their prefixes (e.g. "top" before "to") for clarity;
 *    the lookahead is what guarantees a whole-name match.
 * The `g` flag repairs every occurrence in the string.
 */
const LOST_LATEX_ESCAPE = new RegExp(`(?<!\\\\)\\\\(${LATEX_ESCAPE_COMMANDS})(?![A-Za-z])`, 'g');

/**
 * Double the backslash of LaTeX commands that JSON would otherwise read as an escape.
 * Input and output are raw JSON text (before JSON.parse), e.g. `"$\frac{1}{2}$"` → `"$\\frac{1}{2}$"`.
 */
export const repairLatexEscapes = (json: string) => json.replace(LOST_LATEX_ESCAPE, '\\\\$1');

/**
 * JSON.parse that turns bad JSON into a retryable schema error. Tolerates ```json fences.
 *
 * Steps: 1) empty/blank text → schema error; 2) trim and strip a leading ```json (or ```) fence
 * and a trailing ``` fence, which some models add around JSON; 3) repair lost LaTeX backslashes;
 * 4) JSON.parse, turning any parse failure into a schema error.
 *
 * @returns The parsed value (still untrusted: callers must validate its shape).
 * @throws AiError('schema') for empty or unparsable text.
 */
export const parseJson = (text: string | undefined | null): unknown => {
  if (!text || !text.trim()) throw new AiError('schema', 'Empty model response');
  const cleaned = repairLatexEscapes(
    text
      .trim()
      .replace(/^```(?:json)?\s*/i, '')
      .replace(/\s*```$/, ''),
  );
  try {
    return JSON.parse(cleaned);
  } catch {
    throw new AiError('schema', 'Model response is not valid JSON');
  }
};

/**
 * Validate a generation response. A wrong overall shape is a schema error (the call is retried).
 * Single bad items are dropped and counted in `rejected`; the rest are kept.
 *
 * Why not reject the whole batch for one bad item? The good questions were already paid for, so
 * we keep them; the caller sees `rejected` and can account for the missing ones.
 *
 * @returns `{ items, rejected }`: valid questions, and how many items were dropped.
 * @throws AiError('schema') when the text is not JSON or has no "questions" array.
 */
export const parseGenerationResponse = (text: string | undefined | null) => {
  const raw = parseJson(text) as { questions?: unknown };
  if (!raw || typeof raw !== 'object' || !Array.isArray(raw.questions)) {
    throw new AiError('schema', 'Model response has no "questions" array');
  }
  const items: GeneratedQuestion[] = [];
  let rejected = 0;
  for (const q of raw.questions) {
    const r = GeneratedQuestionSchema.safeParse(q);
    if (r.success) items.push(r.data);
    else rejected++;
  }
  return { items, rejected };
};

/**
 * Validate a verification response. Unlike generation there is only one item, so any shape
 * problem fails the whole call.
 *
 * @throws AiError('schema') when the text is not JSON or does not match VerificationSchema.
 */
export const parseVerificationResponse = (text: string | undefined | null): VerificationResult => {
  const r = VerificationSchema.safeParse(parseJson(text));
  if (!r.success) throw new AiError('schema', 'Verification response has the wrong shape');
  return r.data;
};
