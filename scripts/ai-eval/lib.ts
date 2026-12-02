/**
 * Pure helpers for the AI scripts in scripts/ai-eval (no DB, no network): CSV, CLI flags,
 * script-check and key-accuracy metrics. Unit-tested in tests/unit/aiEval.test.ts.
 *
 * Who uses this file:
 * - generate-sample.ts (npm run ai:eval)          → parseArgs, intArg, toCsv, letterOf, passesScript, pct, say
 * - summarize.ts (npm run ai:eval:summary)        → parseArgs, parseCsv, summarizeScores, pct, say
 * - wrong-key-test.ts (npm run ai:wrong-key)      → parseArgs, parseCsv, indexOfLetter, letterOf,
 *                                                   summarizeWrongKeys, toCsv, say
 * - backfill-verification.ts (npm run ai:backfill) → parseArgs, intArg, say
 * - ../ai-smoke-ollama.ts (npm run ai:smoke:ollama) → parseArgs, intArg, say
 *
 * Why "pure": everything here only takes values in and returns values out. That keeps the
 * maths behind the launch targets (95% correct keys, 8 of 10 wrong keys caught, 95% script
 * check) easy to unit-test without a database, Redis or an AI provider.
 */
import { scriptRatio } from '../../src/content';
import type { Language } from '../../src/shared/enums';

// ---------------------------------------------------------------- output
/**
 * Print a line to stdout (CLI scripts; the repo lint allows only console.error).
 *
 * Why not console.log? The ESLint config bans console.log in this repo (the app should use the
 * logger). These scripts still need to print normal results, so we write straight to stdout.
 * Errors and warnings in the scripts still use console.error (which goes to stderr).
 *
 * How it works:
 * 1. Each argument is turned into text: objects/arrays (but not null) become JSON, so
 *    `say('done:', { queued: 3 })` prints `done: {"queued":3}`; everything else uses String().
 * 2. The pieces are joined with single spaces (like console.log does).
 * 3. A newline is added at the end and the whole line is written to stdout.
 */
export const say = (...parts: unknown[]) =>
  process.stdout.write(
    parts.map((p) => (typeof p === 'object' && p !== null ? JSON.stringify(p) : String(p))).join(' ') + '\n',
  );

// ---------------------------------------------------------------- CLI
/**
 * `--count=5 --languages=en,hi --dry` → { count: '5', languages: 'en,hi', dry: 'true' }
 *
 * A tiny command-line flag parser (we do not need a library for a few flags).
 * - Only arguments shaped like `--name` or `--name=value` are read; anything else is ignored.
 * - A flag with no `=value` becomes the string 'true' (so `if (args.dry)` works).
 * - All values stay strings; callers convert them (for numbers use intArg below).
 * - Note: the value is always a non-empty string when present, so even `--dry=false` is truthy.
 * - If a flag is given twice, the last one wins.
 */
export const parseArgs = (argv: string[]) => {
  const out: Record<string, string> = {};
  for (const a of argv) {
    // Group 1 = the flag name (letters, digits, _ or -), group 2 = everything after the first "=".
    const m = /^--([\w-]+)(?:=(.*))?$/.exec(a);
    if (m) out[m[1]!] = m[2] ?? 'true';
  }
  return out;
};

/**
 * Read an integer flag value with a default and an allowed range.
 * - `v` is the raw string from parseArgs (undefined when the flag was not given → use `def`).
 * - `min` / `max` are inclusive limits (defaults 1 and 10,000).
 * - Throws a readable error for non-numbers or out-of-range values, so a typo such as
 *   `--count=abc` stops the script before any (paid) AI call is made.
 * Example: intArg('5', 3) → 5; intArg(undefined, 3) → 3; intArg('0', 3) → throws (min is 1).
 */
export const intArg = (v: string | undefined, def: number, min = 1, max = 10_000) => {
  const n = v === undefined ? def : Number.parseInt(v, 10);
  if (!Number.isFinite(n) || n < min || n > max)
    throw new Error(`Expected an integer ${min}–${max}, got "${v}"`);
  return n;
};

// ---------------------------------------------------------------- CSV (RFC 4180, UTF-8 + BOM for Excel)
/**
 * Byte-order mark so Excel opens the UTF-8 CSV (Devanagari) correctly.
 *
 * The BOM is the invisible character U+FEFF placed at the very start of the file. Without it,
 * Excel on Windows guesses an old ANSI code page and Hindi/Sanskrit text shows up as garbage
 * (mojibake). With it, Excel knows the file is UTF-8. parseCsv strips it again when reading.
 */
const BOM = String.fromCharCode(0xfeff);
/** A cell must be wrapped in double quotes if it contains a quote, a comma or a line break. */
const needsQuote = /[",\r\n]/;
/**
 * Turn one value into one CSV cell (RFC 4180 rules).
 * - null / undefined → empty cell.
 * - Text with a quote, comma or newline is wrapped in quotes, and every `"` inside is doubled
 *   (`say "hi"` → `"say ""hi"""`). This is the standard CSV way to escape a quote.
 * - Anything else is written as-is.
 */
export const csvCell = (v: unknown) => {
  const s = v === null || v === undefined ? '' : String(v);
  return needsQuote.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
};

/**
 * Build a whole CSV file as a string.
 * - `header` decides both the first line AND the column order; each row object is read by
 *   those header names (missing keys become empty cells, extra keys are ignored).
 * - Starts with the BOM (for Excel), uses Windows line endings (\r\n) as RFC 4180 says,
 *   and ends with a final \r\n.
 */
export const toCsv = (header: string[], rows: Record<string, unknown>[]) =>
  BOM +
  [header.map(csvCell).join(','), ...rows.map((r) => header.map((h) => csvCell(r[h])).join(','))].join(
    '\r\n',
  ) +
  '\r\n';

/**
 * Parse CSV text into objects keyed by the header row. Handles quotes, commas and newlines in cells.
 *
 * Used to read CSV files that content admins edited (often in Excel or Google Sheets), so it must
 * accept a BOM, Windows (\r\n) or Unix (\n) line endings, and quoted cells.
 *
 * How it works (a small "state machine" that reads one character at a time):
 * 1. Remove a leading BOM if there is one.
 * 2. Keep three pieces of state: the current `cell` text, the current `row` (finished cells),
 *    and `quoted` = are we inside a "..." cell right now?
 * 3. Inside quotes (`quoted` is true):
 *    a. `""` (two quotes in a row) means one literal quote character → add `"` and skip the 2nd.
 *    b. A single `"` closes the quoted part → leave quoted mode.
 *    c. Any other character (including commas and line breaks) is just text in the cell.
 * 4. Outside quotes:
 *    a. `"` opens quoted mode (the quote itself is not added to the cell).
 *    b. `,` ends the cell → push it onto the row and start a new empty cell.
 *    c. `\n` or `\r` ends the cell AND the row. For `\r\n` (Windows) we skip the `\n` too, so it
 *       does not create an extra empty row.
 *    d. Anything else is added to the cell.
 * 5. After the loop, if the file did not end with a newline, the last cell/row is still pending,
 *    so we push it.
 * 6. Drop rows where every cell is blank (e.g. trailing empty lines from Excel).
 * 7. The first remaining row is the header (names trimmed). Each other row becomes an object
 *    { headerName: trimmedValue }. Missing cells become ''. No header at all → [].
 */
export const parseCsv = (text: string): Record<string, string>[] => {
  const src = text.replace(new RegExp(`^${BOM}`), '');
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = '';
  let quoted = false;
  for (let i = 0; i < src.length; i++) {
    const ch = src[i]!;
    if (quoted) {
      // Step 3: inside a quoted cell.
      if (ch === '"' && src[i + 1] === '"') {
        // 3a: escaped quote ("") → one literal ".
        cell += '"';
        i++;
      } else if (ch === '"')
        quoted = false; // 3b: closing quote.
      else cell += ch; // 3c: commas/newlines are plain text here.
    } else if (ch === '"')
      quoted = true; // 4a: opening quote.
    else if (ch === ',') {
      // 4b: end of cell.
      row.push(cell);
      cell = '';
    } else if (ch === '\n' || ch === '\r') {
      // 4c: end of row; treat \r\n as ONE line break.
      if (ch === '\r' && src[i + 1] === '\n') i++;
      row.push(cell);
      rows.push(row);
      row = [];
      cell = '';
    } else cell += ch; // 4d: normal character.
  }
  // Step 5: last line had no trailing newline.
  if (cell !== '' || row.length) {
    row.push(cell);
    rows.push(row);
  }
  // Steps 6–7: skip blank rows, then map the body rows onto the header names.
  const [header, ...body] = rows.filter((r) => r.some((c) => c.trim() !== ''));
  if (!header) return [];
  const keys = header.map((h) => h.trim());
  return body.map((r) => Object.fromEntries(keys.map((k, i) => [k, (r[i] ?? '').trim()])));
};

// ---------------------------------------------------------------- answer letters
/** Option letters as content admins see them in the CSV: index 0 → A … index 3 → D. */
export const LETTERS = ['A', 'B', 'C', 'D'] as const;
/**
 * Option index → letter. null/undefined/negative (e.g. the verifier chose nothing, or no key
 * was found) and out-of-range indexes give '' so the CSV cell is simply empty.
 */
export const letterOf = (i: number | null | undefined) =>
  i === null || i === undefined || i < 0 ? '' : (LETTERS[i] ?? '');
/**
 * Letter → option index. Forgiving about spaces and case (' b ' → 1).
 * Returns -1 for anything that is not A–D, so callers can skip bad rows.
 */
export const indexOfLetter = (l: string) =>
  LETTERS.indexOf(l.trim().toUpperCase() as (typeof LETTERS)[number]);

// ---------------------------------------------------------------- metrics
/**
 * Spec §6.6 script rule on stem + options (maths ignored): hi/sa ≥ 60% Devanagari, en mostly Latin.
 *
 * Used for the US-2.2 report in ai:eval ("Hindi/Sanskrit questions are really written in
 * Devanagari", target ≥ 95% of accepted hi/sa items pass).
 *
 * How it works:
 * 1. Join the stem and all options into one text and ask scriptRatio for the share of Devanagari
 *    and Latin letters (maths like `$x^2$`, digits, spaces and punctuation are not counted).
 * 2. If there are no Devanagari or Latin letters at all (e.g. only maths / numbers), there is
 *    nothing to judge → pass.
 * 3. English passes when at least 50% of the letters are Latin.
 * 4. Hindi and Sanskrit pass when at least 60% of the letters are Devanagari.
 */
export const passesScript = (language: Language, stem: string, options: string[]) => {
  const r = scriptRatio([stem, ...options].join(' '));
  if (r.devanagari + r.latin === 0) return true;
  return language === 'en' ? r.latin >= 0.5 : r.devanagari >= 0.6;
};

/**
 * share as "95.0%" (or "n/a" when the denominator is 0)
 * Example: pct(19, 20) → "95.0%"; pct(0, 0) → "n/a" (avoids printing "NaN%").
 */
export const pct = (num: number, den: number) => (den ? `${((num / den) * 100).toFixed(1)}%` : 'n/a');

/**
 * Score a reviewed eval CSV (US-2.4 / AI-plan §7 launch target): among rows the pipeline marked
 * auto_verified, how many keys did the content admin confirm as correct (`correct_key` = Y)?
 * Target before launch: ≥ 95%.
 *
 * Why only auto_verified rows? Those questions would go live WITHOUT a human looking at them,
 * so their keys must be right. needs_review rows get a human check anyway.
 *
 * How it works:
 * 1. `scored` = rows where the admin wrote Y or N (any case) in correct_key. Rows left blank
 *    or with other text are not counted (not reviewed yet).
 * 2. `auto` = scored rows whose auto_status is exactly 'auto_verified'.
 * 3. `autoCorrect` = how many of those have correct_key = Y.
 * 4. avg(column) = average of the positive numbers in that column over the scored rows
 *    (blank, 0 and non-numbers are skipped); null when there are none.
 * 5. Accuracy = autoCorrect / auto (null when there are no auto_verified rows).
 * 6. meetsLaunchTarget is true only when there is at least one auto_verified row AND the
 *    accuracy is ≥ 0.95. With zero auto_verified rows we cannot claim the target is met.
 */
export const summarizeScores = (rows: Record<string, string>[]) => {
  const scored = rows.filter((r) => /^[YN]$/i.test(r.correct_key ?? ''));
  const auto = scored.filter((r) => r.auto_status === 'auto_verified');
  const autoCorrect = auto.filter((r) => /^Y$/i.test(r.correct_key!)).length;
  // Average of a 1–5 score column (clarity / syllabus_fit) over the reviewed rows.
  const avg = (key: string) => {
    const vals = scored.map((r) => Number(r[key])).filter((n) => Number.isFinite(n) && n > 0);
    return vals.length ? vals.reduce((a, b) => a + b, 0) / vals.length : null;
  };
  return {
    rows: rows.length,
    scored: scored.length,
    autoVerified: auto.length,
    autoVerifiedCorrect: autoCorrect,
    autoVerifiedKeyAccuracy: auto.length ? autoCorrect / auto.length : null,
    meetsLaunchTarget: auto.length > 0 && autoCorrect / auto.length >= 0.95,
    avgClarity: avg('clarity'),
    avgSyllabusFit: avg('syllabus_fit'),
  };
};

/**
 * US-2.4: of the deliberately wrong keys, how many did the verifier flag? Target ≥ 8 of 10 (80%).
 *
 * Input: one entry per test question: was its key deliberately wrong, and what status did the
 * verification decide ('needs_review' = flagged for a human).
 *
 * How it works:
 * 1. Split the results into `wrong` (deliberately wrong key) and `right` (correct key).
 * 2. `caught` = wrong-key questions that ended in needs_review (the verifier noticed).
 * 3. correctKeysFlagged = correct-key questions that still went to needs_review. This does not
 *    fail the test; it just shows how much extra human review work the verifier creates.
 * 4. passes = there is at least one wrong key AND caught / wrong ≥ 0.8.
 *    (With no wrong keys in the input the test cannot pass: nothing was actually tested.)
 */
export const summarizeWrongKeys = (
  results: { wrongKey: boolean; status: 'auto_verified' | 'needs_review' }[],
) => {
  const wrong = results.filter((r) => r.wrongKey);
  const right = results.filter((r) => !r.wrongKey);
  const caught = wrong.filter((r) => r.status === 'needs_review').length;
  return {
    total: results.length,
    wrongKeys: wrong.length,
    wrongKeysFlagged: caught,
    correctKeysFlagged: right.filter((r) => r.status === 'needs_review').length,
    passes: wrong.length > 0 && caught / wrong.length >= 0.8,
  };
};
