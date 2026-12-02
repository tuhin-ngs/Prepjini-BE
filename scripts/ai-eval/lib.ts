/**
 * Pure helpers for the AI scripts in scripts/ai-eval (no DB, no network): CSV, CLI flags,
 * script-check and key-accuracy metrics. Unit-tested in tests/unit/aiEval.test.ts.
 */
import { scriptRatio } from '../../src/content';
import type { Language } from '../../src/shared/enums';

// ---------------------------------------------------------------- output
/** Print a line to stdout (CLI scripts; the repo lint allows only console.error). */
export const say = (...parts: unknown[]) =>
  process.stdout.write(
    parts.map((p) => (typeof p === 'object' && p !== null ? JSON.stringify(p) : String(p))).join(' ') + '\n',
  );

// ---------------------------------------------------------------- CLI
/** `--count=5 --languages=en,hi --dry` → { count: '5', languages: 'en,hi', dry: 'true' } */
export const parseArgs = (argv: string[]) => {
  const out: Record<string, string> = {};
  for (const a of argv) {
    const m = /^--([\w-]+)(?:=(.*))?$/.exec(a);
    if (m) out[m[1]!] = m[2] ?? 'true';
  }
  return out;
};

export const intArg = (v: string | undefined, def: number, min = 1, max = 10_000) => {
  const n = v === undefined ? def : Number.parseInt(v, 10);
  if (!Number.isFinite(n) || n < min || n > max)
    throw new Error(`Expected an integer ${min}–${max}, got "${v}"`);
  return n;
};

// ---------------------------------------------------------------- CSV (RFC 4180, UTF-8 + BOM for Excel)
/** Byte-order mark so Excel opens the UTF-8 CSV (Devanagari) correctly. */
const BOM = String.fromCharCode(0xfeff);
const needsQuote = /[",\r\n]/;
export const csvCell = (v: unknown) => {
  const s = v === null || v === undefined ? '' : String(v);
  return needsQuote.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
};

export const toCsv = (header: string[], rows: Record<string, unknown>[]) =>
  BOM +
  [header.map(csvCell).join(','), ...rows.map((r) => header.map((h) => csvCell(r[h])).join(','))].join(
    '\r\n',
  ) +
  '\r\n';

/** Parse CSV text into objects keyed by the header row. Handles quotes, commas and newlines in cells. */
export const parseCsv = (text: string): Record<string, string>[] => {
  const src = text.replace(new RegExp(`^${BOM}`), '');
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = '';
  let quoted = false;
  for (let i = 0; i < src.length; i++) {
    const ch = src[i]!;
    if (quoted) {
      if (ch === '"' && src[i + 1] === '"') {
        cell += '"';
        i++;
      } else if (ch === '"') quoted = false;
      else cell += ch;
    } else if (ch === '"') quoted = true;
    else if (ch === ',') {
      row.push(cell);
      cell = '';
    } else if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && src[i + 1] === '\n') i++;
      row.push(cell);
      rows.push(row);
      row = [];
      cell = '';
    } else cell += ch;
  }
  if (cell !== '' || row.length) {
    row.push(cell);
    rows.push(row);
  }
  const [header, ...body] = rows.filter((r) => r.some((c) => c.trim() !== ''));
  if (!header) return [];
  const keys = header.map((h) => h.trim());
  return body.map((r) => Object.fromEntries(keys.map((k, i) => [k, (r[i] ?? '').trim()])));
};

// ---------------------------------------------------------------- answer letters
export const LETTERS = ['A', 'B', 'C', 'D'] as const;
export const letterOf = (i: number | null | undefined) =>
  i === null || i === undefined || i < 0 ? '' : (LETTERS[i] ?? '');
export const indexOfLetter = (l: string) =>
  LETTERS.indexOf(l.trim().toUpperCase() as (typeof LETTERS)[number]);

// ---------------------------------------------------------------- metrics
/** Spec §6.6 script rule on stem + options (maths ignored): hi/sa ≥ 60% Devanagari, en mostly Latin. */
export const passesScript = (language: Language, stem: string, options: string[]) => {
  const r = scriptRatio([stem, ...options].join(' '));
  if (r.devanagari + r.latin === 0) return true;
  return language === 'en' ? r.latin >= 0.5 : r.devanagari >= 0.6;
};

/** share as "95.0%" (or "n/a" when the denominator is 0) */
export const pct = (num: number, den: number) => (den ? `${((num / den) * 100).toFixed(1)}%` : 'n/a');

/**
 * Score a reviewed eval CSV (US-2.4 / AI-plan §7 launch target): among rows the pipeline marked
 * auto_verified, how many keys did the content admin confirm as correct (`correct_key` = Y)?
 * Target before launch: ≥ 95%.
 */
export const summarizeScores = (rows: Record<string, string>[]) => {
  const scored = rows.filter((r) => /^[YN]$/i.test(r.correct_key ?? ''));
  const auto = scored.filter((r) => r.auto_status === 'auto_verified');
  const autoCorrect = auto.filter((r) => /^Y$/i.test(r.correct_key!)).length;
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

/** US-2.4: of the deliberately wrong keys, how many did the verifier flag? Target ≥ 8 of 10 (80%). */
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
