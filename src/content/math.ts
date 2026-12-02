/**
 * Splits md_katex_v1 text (spec §7.1) into text / maths / code segments.
 * The ONLY place that understands the delimiters; every other content helper builds on it.
 *
 *   $$...$$  display maths        $...$  inline maths
 *   \$       a literal dollar (currency), stays in text
 *   `...`    inline code: nothing inside is treated as maths
 *
 * An unclosed `$` / `$$` makes the rest of the string a text segment and sets `unbalanced`.
 */
export type Segment =
  | { type: 'text'; value: string }
  | { type: 'code'; value: string } // includes the backticks
  | { type: 'math'; value: string; display: boolean }; // value excludes the delimiters

export interface SplitResult {
  segments: Segment[];
  unbalanced: boolean;
}

/** Split text into text / math / code segments (see the header for the delimiter rules). */
export const splitMath = (input: string): SplitResult => {
  const segments: Segment[] = [];
  let text = '';
  let unbalanced = false;
  const flushText = () => {
    if (text) segments.push({ type: 'text', value: text });
    text = '';
  };

  let i = 0;
  while (i < input.length) {
    const ch = input[i]!;

    if (ch === '\\' && input[i + 1] === '$') {
      text += '\\$';
      i += 2;
      continue;
    }

    if (ch === '`') {
      const end = input.indexOf('`', i + 1);
      if (end === -1) {
        text += input.slice(i); // a lone backtick is just text
        break;
      }
      flushText();
      segments.push({ type: 'code', value: input.slice(i, end + 1) });
      i = end + 1;
      continue;
    }

    if (ch === '$') {
      const display = input[i + 1] === '$';
      const open = display ? 2 : 1;
      const close = findClosingDollar(input, i + open, display);
      if (close === -1) {
        unbalanced = true;
        text += input.slice(i);
        break;
      }
      flushText();
      segments.push({ type: 'math', value: input.slice(i + open, close), display });
      i = close + open;
      continue;
    }

    text += ch;
    i++;
  }
  flushText();
  return { segments, unbalanced };
};

/** Index of the closing `$` (or `$$`), skipping `\$` escapes inside the maths. -1 if none. */
const findClosingDollar = (s: string, from: number, display: boolean): number => {
  for (let j = from; j < s.length; j++) {
    if (s[j] === '\\') {
      j++; // skip the escaped character (\$, \\, \{ ...)
      continue;
    }
    if (s[j] === '$' && (!display || s[j + 1] === '$')) return j;
  }
  return -1;
};

/** Rebuild text from segments (inverse of splitMath for balanced input). */
export const joinSegments = (segments: readonly Segment[]): string =>
  segments
    .map((s) => (s.type === 'math' ? (s.display ? `$$${s.value}$$` : `$${s.value}$`) : s.value))
    .join('');
