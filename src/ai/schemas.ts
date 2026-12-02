import { z } from 'zod';
import { BLOOM_LEVELS } from '../shared/enums';
import { AiError } from './errors';
import type { GeneratedQuestion, VerificationResult } from './types';

/**
 * Appendix B as (1) JSON Schema, sent to the model as the response schema, and (2) zod,
 * used to validate what comes back. Model output is untrusted: always validate (spec §15.2).
 */

// ---------- B.1 generation ----------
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

export const generationJsonSchema = {
  type: 'object',
  properties: {
    questions: { type: 'array', minItems: 1, maxItems: 10, items: questionJsonSchema },
  },
  required: ['questions'],
} as const;

// ---------- B.2 verification ----------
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
export const GeneratedQuestionSchema = z.object({
  stem: z.string().trim().min(1),
  options: z.array(z.string()).length(4),
  correctIndex: z.number().int().min(0).max(3),
  explanation: z.string().trim().min(1),
  distractorRationales: z.array(z.string()).length(4),
  bloomLevel: z.enum(BLOOM_LEVELS),
  tags: z.array(z.string()).max(5).default([]),
});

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
 */
const LATEX_ESCAPE_COMMANDS =
  // \ne, \ni, \nu are left out on purpose: "\ne.g." / "\ni.e." are more likely a real newline.
  'beta|bar|binom|begin|boxed|bigl|bigr|big|bmod|bot|bullet|frac|forall|flat|neq|nabla|neg|notin|not|nleq|ngeq|right|rho|rangle|rfloor|rceil|rm|times|theta|tanh|tan|tau|textbf|text|therefore|tfrac|triangle|tilde|top|to';
const LOST_LATEX_ESCAPE = new RegExp(`(?<!\\\\)\\\\(${LATEX_ESCAPE_COMMANDS})(?![A-Za-z])`, 'g');

/** Double the backslash of LaTeX commands that JSON would otherwise read as an escape. */
export const repairLatexEscapes = (json: string) => json.replace(LOST_LATEX_ESCAPE, '\\\\$1');

/** JSON.parse that turns bad JSON into a retryable schema error. Tolerates ```json fences. */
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

export const parseVerificationResponse = (text: string | undefined | null): VerificationResult => {
  const r = VerificationSchema.safeParse(parseJson(text));
  if (!r.success) throw new AiError('schema', 'Verification response has the wrong shape');
  return r.data;
};
