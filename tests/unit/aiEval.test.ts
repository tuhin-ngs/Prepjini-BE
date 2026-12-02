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
  it('parses --flags', () => {
    expect(parseArgs(['--count=5', '--languages=en,hi', '--dry', 'x'])).toEqual({
      count: '5',
      languages: 'en,hi',
      dry: 'true',
    });
    expect(intArg(undefined, 3)).toBe(3);
    expect(() => intArg('0', 3)).toThrow();
  });

  it('CSV round-trips quotes, commas, newlines, maths and Devanagari', () => {
    const rows = [
      { stem: 'He said "hi", then left', opt: 'line1\nline2', hi: '$12 + 7$ का मान?' },
      { stem: 'plain', opt: '', hi: 'सर्वे' },
    ];
    const csv = toCsv(['stem', 'opt', 'hi'], rows);
    expect(csv.startsWith('﻿')).toBe(true);
    expect(parseCsv(csv)).toEqual(rows);
  });

  it('letters ↔ indexes', () => {
    expect(letterOf(2)).toBe('C');
    expect(letterOf(null)).toBe('');
    expect(indexOfLetter(' b ')).toBe(1);
    expect(indexOfLetter('E')).toBe(-1);
  });

  it('script check: hi needs Devanagari; maths is ignored', () => {
    expect(passesScript('hi', '$12 + 7$ का मान क्या है?', ['$19$', '$18$', '$20$', '$29$'])).toBe(true);
    expect(passesScript('hi', 'What is $12 + 7$?', ['$19$', '$18$', '$20$', '$29$'])).toBe(false);
    expect(passesScript('en', 'What is $12 + 7$?', ['$19$', '$18$', '$20$', '$29$'])).toBe(true);
  });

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

  it('US-2.4: at least 8 of 10 wrong keys flagged', () => {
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
