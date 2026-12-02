import { splitMath } from './math';

/**
 * Which script the letters of a text are in (spec §6.6: hi/sa need ≥ 60% Devanagari letters,
 * maths excluded; en needs Latin). Thresholds live in the static checks, not here.
 *
 * Counts letters and combining marks only (digits, punctuation and spaces are ignored), outside
 * maths and inline code. Returns shares in [0, 1]; a text with no letters returns 0 for both.
 */
// Script_Extensions also covers marks Devanagari shares with other Indic scripts.
const DEVANAGARI = /\p{Script_Extensions=Devanagari}/u;
const LATIN = /\p{Script=Latin}/u;
const LETTER = /[\p{L}\p{M}]/gu;

export interface ScriptRatio {
  devanagari: number;
  latin: number;
}

/** Share of Devanagari and Latin letters in `text` (maths and code ignored). */
export const scriptRatio = (text: string): ScriptRatio => {
  const prose = splitMath(text.normalize('NFC'))
    .segments.filter((s) => s.type === 'text')
    .map((s) => s.value)
    .join(' ');
  const letters = prose.match(LETTER) ?? [];
  if (!letters.length) return { devanagari: 0, latin: 0 };
  let dev = 0;
  let lat = 0;
  for (const ch of letters) {
    if (DEVANAGARI.test(ch)) dev++;
    else if (LATIN.test(ch)) lat++;
  }
  return { devanagari: dev / letters.length, latin: lat / letters.length };
};

/** Shortcut: scriptRatio(text).devanagari. */
export const devanagariRatio = (text: string): number => scriptRatio(text).devanagari;
