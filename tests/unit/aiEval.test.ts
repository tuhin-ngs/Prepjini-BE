/**
 * Unit tests for scripts/ai-eval/lib.ts: the pure helpers behind the AI evaluation scripts
 * (npm run ai:eval, ai:eval:summary, ai:wrong-key, ai:backfill, ai:smoke:ollama).
 *
 * What it proves (AI-plan §7 Testing):
 * - CLI flag parsing and integer flag validation work.
 * - The CSV writer/reader round-trip the hard cases content admins hit in Excel: quotes, commas,
 *   newlines, LaTeX maths and Devanagari (with the UTF-8 BOM Excel needs).
 * - The metric maths behind the launch gates is right:
 *   - US-2.2 script check (hi/sa must be in Devanagari, maths ignored),
 *   - AI-plan §7 launch target (≥ 95% correct keys among auto_verified items),
 *   - US-2.4 (≥ 8 of 10 deliberately wrong keys flagged).
 * - The shipped wrong-key-template.csv is valid input for ai:wrong-key.
 *
 * How to run: `npm test` (unit suite) or `npx vitest run tests/unit/aiEval.test.ts`.
 * Needs nothing external: no DB, no Redis, no AI provider (only reads one CSV file from disk).
 */
import fs from 'fs';
import path from 'path';
import { describe, expect, it } from 'vitest';
import {
  indexOfLetter,
  intArg,
  letterOf,
  parseArgs,
  parseCsv,
  passesScript,
  pct,
  summarizeScores,
  summarizeWrongKeys,
  toCsv,
} from '../../scripts/ai-eval/lib';

describe('ai-eval helpers', () => {
  // Scenario: the scripts read flags like `--count=5` and bare switches like `--dry`.
  // Expect: `--name=value` keeps the value as a string, a bare `--dry` becomes 'true', and a
  // stray positional word ('x') is ignored. intArg falls back to the default when the flag is
  // missing and throws for out-of-range input ('0' is below the minimum of 1), so a typo stops
  // a script before it makes paid AI calls.
  it('parses --flags', () => {
    expect(parseArgs(['--count=5', '--languages=en,hi', '--dry', 'x'])).toEqual({
      count: '5',
      languages: 'en,hi',
      dry: 'true',
    });
    expect(intArg(undefined, 3)).toBe(3);
    expect(() => intArg('0', 3)).toThrow();
  });

  // Scenario: ai:eval writes a CSV that content admins edit, and ai:eval:summary reads it back.
  // Why: question text often contains quotes, commas, line breaks, `$…$` maths and Hindi/Sanskrit;
  // any of these could break a naive CSV and shift columns, corrupting the scores.
  // Steps: write two rows with toCsv, check the file starts with the BOM (U+FEFF, the invisible
  // first character in the string below, which makes Excel read UTF-8), then parseCsv must give
  // back exactly the same objects (including an empty cell).
  it('CSV round-trips quotes, commas, newlines, maths and Devanagari', () => {
    // Row 1 hits every escaping case: embedded quotes + comma, a newline, maths + Devanagari.
    const rows = [
      { stem: 'He said "hi", then left', opt: 'line1\nline2', hi: '$12 + 7$ का मान?' },
      { stem: 'plain', opt: '', hi: 'सर्वे' },
    ];
    const csv = toCsv(['stem', 'opt', 'hi'], rows);
    expect(csv.startsWith('﻿')).toBe(true);
    expect(parseCsv(csv)).toEqual(rows);
  });

  // Scenario: the CSV shows answers as letters A–D, the code uses indexes 0–3.
  // Expect: 2 → 'C'; null (verifier chose nothing) → '' (empty cell); input is trimmed and
  // case-insensitive (' b ' → 1); anything outside A–D → -1 so ai:wrong-key can skip the row.
  it('letters ↔ indexes', () => {
    expect(letterOf(2)).toBe('C');
    expect(letterOf(null)).toBe('');
    expect(indexOfLetter(' b ')).toBe(1);
    expect(indexOfLetter('E')).toBe(-1);
  });

  // Scenario: US-2.2 / spec §6.6 script rule used by ai:eval's "script check" report.
  // Expect: a Hindi question written in Devanagari passes even though the options are pure maths
  // (maths is not counted); the same question written in English FAILS when tagged 'hi'
  // (that is the bug this check catches: the model answered in the wrong script);
  // and it passes when tagged 'en'.
  it('script check: hi needs Devanagari; maths is ignored', () => {
    expect(passesScript('hi', '$12 + 7$ का मान क्या है?', ['$19$', '$18$', '$20$', '$29$'])).toBe(true);
    expect(passesScript('hi', 'What is $12 + 7$?', ['$19$', '$18$', '$20$', '$29$'])).toBe(false);
    expect(passesScript('en', 'What is $12 + 7$?', ['$19$', '$18$', '$20$', '$29$'])).toBe(true);
  });

  // Scenario: AI-plan §7 launch target computed by ai:eval:summary.
  // Data (22 rows): 19 auto_verified with a confirmed-correct key (Y), 1 auto_verified with a
  // wrong key (N), 1 needs_review row (scored, but not auto_verified so it is not in the
  // accuracy), and 1 auto_verified row not scored yet (blank correct_key → ignored).
  // Expect: 20 scored auto_verified, 19 correct → exactly 95% → target met (the boundary is
  // inclusive). Average clarity is over the 20 rows that have a clarity number.
  // Then rows.slice(18) keeps only [1 Y auto, 1 N auto, needs_review, blank] → 1 of 2 = 50% → not met.
  // Also checks pct formatting and its "n/a" for a zero denominator.
  it('launch target: ≥ 95% correct keys among auto_verified', () => {
    const rows = [
      ...Array(19).fill({ auto_status: 'auto_verified', correct_key: 'Y', clarity: '4', syllabus_fit: '5' }),
      { auto_status: 'auto_verified', correct_key: 'N', clarity: '2', syllabus_fit: '3' },
      { auto_status: 'needs_review', correct_key: 'N' },
      { auto_status: 'auto_verified', correct_key: '' }, // not scored yet
    ];
    const s = summarizeScores(rows);
    expect(s).toMatchObject({
      rows: 22,
      scored: 21,
      autoVerified: 20,
      autoVerifiedCorrect: 19,
      meetsLaunchTarget: true,
    });
    expect(s.autoVerifiedKeyAccuracy).toBeCloseTo(0.95);
    expect(s.avgClarity).toBeCloseTo((19 * 4 + 2) / 20);
    expect(summarizeScores(rows.slice(18)).meetsLaunchTarget).toBe(false);
    expect(pct(19, 20)).toBe('95.0%');
    expect(pct(1, 0)).toBe('n/a');
  });

  // Scenario: US-2.4 acceptance rule used by ai:wrong-key ("50 questions with 10 deliberately
  // wrong keys, at least 8 flagged").
  // Expect: 8 flagged → passes (exactly 80%, boundary inclusive); 7 flagged → fails.
  // The 40 correct-key rows are all auto_verified, so correctKeysFlagged is 0.
  it('US-2.4: at least 8 of 10 wrong keys flagged', () => {
    // Build the 50-question result set: 10 wrong keys, the first `flagged` of them sent to
    // needs_review (= caught), plus 40 correct keys that the verifier accepted.
    const run = (flagged: number) =>
      summarizeWrongKeys([
        ...Array.from(
          { length: 10 },
          (_, i) => ({ wrongKey: true, status: i < flagged ? 'needs_review' : 'auto_verified' }) as const,
        ),
        ...Array.from({ length: 40 }, () => ({ wrongKey: false, status: 'auto_verified' }) as const),
      ]);
    expect(run(8)).toMatchObject({
      total: 50,
      wrongKeys: 10,
      wrongKeysFlagged: 8,
      correctKeysFlagged: 0,
      passes: true,
    });
    expect(run(7).passes).toBe(false);
  });

  // Scenario: scripts/ai-eval/wrong-key-template.csv is the example input for ai:wrong-key.
  // Expect: it parses into its 3 example rows with key_is_wrong N, Y, N; the LaTeX backslash in
  // `$30^\circ$` survives (written '\\circ' in this TS string) inside a quoted cell; and every
  // row's `correct` is a valid A–D letter, so the script would not skip any row.
  it('the wrong-key template parses into valid rows', () => {
    const rows = parseCsv(
      fs.readFileSync(path.resolve(__dirname, '../../scripts/ai-eval/wrong-key-template.csv'), 'utf8'),
    );
    expect(rows).toHaveLength(3);
    expect(rows.map((r) => r.key_is_wrong)).toEqual(['N', 'Y', 'N']);
    expect(rows[0]!.stem).toContain('$30^\\circ$');
    expect(rows.every((r) => indexOfLetter(r.correct!) >= 0)).toBe(true);
  });
});
