/**
 * Unit tests for the worker pipeline trace (src/modules/generation/pipelineLog.ts).
 *
 * What it proves:
 * - disabled (the default in test) → nothing is written, heartbeat timers are never started;
 * - enabled → header / batch / question / verdict / ai / summary lines carry the job prefix;
 * - stems are flattened and cut short; only indexes and confidence are printed for verdicts;
 * - small formatters (duration, USD, counts, IST timestamp).
 *
 * How to run: `npm test` or `npx vitest run tests/unit/pipelineLog.test.ts`. Needs nothing external.
 */
import { describe, expect, it } from 'vitest';
import {
  createPipelineTrace,
  describeModels,
  fmtCounts,
  fmtMs,
  fmtUsd,
  istStamp,
  shortStem,
} from '../../src/modules/generation/pipelineLog';

const JOB = '01a23a76-1fea-7479-949c-91562c791500';

const capture = (enabled: boolean) => {
  const lines: string[] = [];
  const trace = createPipelineTrace('generation', JOB, { enabled, write: (t) => lines.push(t) });
  return { trace, lines, text: () => lines.join('\n') };
};

describe('pipeline trace', () => {
  it('writes nothing when disabled', () => {
    const { trace, lines } = capture(false);
    trace.header(['x']);
    trace.batchStart(1, 10, 0, 20);
    trace.step('static', '9 passed');
    trace.question('Q1/10', 'stem', 'static ✓');
    trace.summary('completed', ['y']);
    const stop = trace.waiting('model');
    stop();
    expect(trace.enabled).toBe(false);
    expect(lines).toEqual([]);
  });

  it('prints header, batch, per-question, verdict, ai and summary lines with the job prefix', () => {
    const { trace, text } = capture(true);
    trace.header(['provider=ollama']);
    trace.batchStart(1, 10, 0, 20);
    trace.question('Q2/10', 'What is 12 + 12?', 'static ✗ option_count');
    trace.verdict(
      'Q1/10',
      'Riya has 23 apples',
      { keyIndex: 2, chosenIndex: 2, confidence: 0.94, issues: [] },
      'auto_verified',
    );
    trace.verdict(
      'Q4/10',
      'What is 47 + 38?',
      { keyIndex: 1, chosenIndex: null, confidence: 0, issues: ['verification_failed'] },
      'needs_review',
    );
    trace.ai({
      provider: 'ollama',
      purpose: 'generate',
      model: 'gemma3:4b',
      inputTokens: 1840,
      outputTokens: 2210,
      latencyMs: 41_234,
      success: true,
    });
    trace.ai({
      provider: 'ollama',
      purpose: 'verify',
      model: 'qwen3:4b',
      inputTokens: 0,
      outputTokens: 0,
      latencyMs: 300,
      success: false,
    });
    trace.summary('completed', ['accepted=20']);
    const out = text();

    expect(out).toContain('GENERATION PIPELINE  job 01a23a76');
    expect(out).toContain('provider=ollama');
    expect(out).toContain('Batch 1  (want 10, accepted 0/20)');
    expect(out).toContain('[01a23a76]  Q2/10');
    expect(out).toContain('static ✗ option_count');
    expect(out).toMatch(/✓ Q1\/10 .*key=2 ans=2 conf=0\.94 auto_verified/);
    expect(out).toMatch(/⚑ Q4\/10 .*key=1 ans=- conf=0\.00 needs_review {2}issues=verification_failed/);
    expect(out).toMatch(
      /ai {2}generate ollama\/gemma3:4b {2}in=1840 out=2210 {2}41\.2s {2}\$0\.000000 {2}ok/,
    );
    expect(out).toContain('✗ FAILED');
    expect(out).toContain('SUMMARY generation 01a23a76  outcome=completed');
  });

  it('flattens and cuts long stems', () => {
    const s = shortStem(`**Bold**  line one\nline two ${'x'.repeat(200)}`, 30);
    expect(s).toHaveLength(30);
    expect(s).not.toContain('*');
    expect(s).not.toContain('\n');
    expect(s.trimEnd().endsWith('…"')).toBe(true);
    expect(shortStem('short', 20)).toBe('"short"'.padEnd(20));
  });
});

describe('formatters', () => {
  it('formats durations, money, counts and IST time', () => {
    expect(fmtMs(950)).toBe('950ms');
    expect(fmtMs(41_234)).toBe('41.2s');
    expect(fmtMs(192_000)).toBe('3m12s');
    expect(fmtUsd(1234)).toBe('$0.001234');
    expect(fmtCounts({ schema: 1, near_dup: 0, exact_dup: 3 })).toBe('schema=1 exact_dup=3');
    expect(fmtCounts({})).toBe('none');
    expect(istStamp(new Date('2026-12-03T06:22:07Z'))).toBe('2026-12-03 11:52:07 IST');
  });

  it('describes the fake provider as not real AI', () => {
    expect(describeModels('fake').where).toContain('NOT real AI');
  });
});
