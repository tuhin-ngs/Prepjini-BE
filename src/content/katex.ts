import katex from 'katex';
import 'katex/contrib/mhchem'; // registers \ce{} and \pu{} for chemistry (spec §7.1)
import { splitMath } from './math';

/**
 * Check that every maths segment renders with KaTeX (spec §6.6 "All maths renders", US-3.x:
 * "invalid maths shows an inline error and blocks saving").
 *
 * The FE must use the same KaTeX version (see package.json) so preview == student view.
 */
export interface KatexError {
  segment: string; // the maths source, without delimiters ('' for an unclosed $)
  message: string;
}

export interface KatexResult {
  ok: boolean;
  errors: KatexError[];
}

/** Render every $…$ / $$…$$ in `text`; ok=false with one error per broken maths piece. */
export const validateKatex = (text: string): KatexResult => {
  const { segments, unbalanced } = splitMath(text);
  const errors: KatexError[] = [];
  if (unbalanced) errors.push({ segment: '', message: 'Unclosed $ or $$ (write \\$ for a dollar sign)' });

  for (const s of segments) {
    if (s.type !== 'math') continue;
    if (!s.value.trim()) {
      errors.push({ segment: s.value, message: 'Empty maths' });
      continue;
    }
    // \href, \url, \includegraphics, \htmlClass ... are never allowed in question content.
    const untrusted: string[] = [];
    try {
      katex.renderToString(s.value, {
        displayMode: s.display,
        throwOnError: true,
        strict: 'ignore',
        trust: (ctx) => {
          untrusted.push(ctx.command);
          return false;
        },
        maxSize: 20,
        maxExpand: 1000,
      });
    } catch (err) {
      errors.push({ segment: s.value, message: (err as Error).message.replace(/^KaTeX parse error: /, '') });
      continue;
    }
    if (untrusted.length) {
      errors.push({
        segment: s.value,
        message: `Not allowed in questions: ${[...new Set(untrusted)].join(', ')}`,
      });
    }
  }
  return { ok: errors.length === 0, errors };
};
