import { describe, expect, it } from 'vitest';
import { istDate, istDayStart, nextIstMidnight } from '../../src/modules/generation/budget';
import { computeGap, roundUp, type GapInput } from '../../src/modules/generation/planner';
import { mapLimit } from '../../src/modules/generation/processors/generate';
import { defaultSettings, mergeSettings, quotaFor } from '../../src/modules/generation/settings';
import { decideStatus } from '../../src/modules/generation/verify';

const gap = (over: Partial<GapInput>) =>
  computeGap({
    requestedCount: 20,
    available: 0,
    mode: 'fixed',
    kind: 'on_demand',
    poolMultiplier: 2,
    minBatch: 10,
    maxJobSize: 50,
    seedMaxJobSize: 200,
    ...over,
  });

describe('planner gap maths (spec §6.4)', () => {
  it('roundUp', () => {
    expect(roundUp(26, 10)).toBe(30);
    expect(roundUp(30, 10)).toBe(30);
    expect(roundUp(1, 10)).toBe(10);
  });

  it('enough in the bank → use_bank (no job, no AI)', () => {
    expect(gap({ available: 20 })).toEqual({ action: 'use_bank', available: 20, needed: 20 });
  });

  it('random_per_student needs count × POOL_MULTIPLIER', () => {
    expect(gap({ mode: 'random_per_student', available: 39 })).toEqual({
      action: 'generate',
      available: 39,
      needed: 40,
      target: 10,
    });
    expect(gap({ mode: 'random_per_student', available: 40 }).action).toBe('use_bank');
  });

  it('spec example: needed 40, available 14 → target 30', () => {
    expect(gap({ mode: 'random_per_student', available: 14 })).toMatchObject({ needed: 40, target: 30 });
  });

  it('caps on-demand jobs at MAX_JOB_SIZE and seed jobs at 200', () => {
    expect(gap({ requestedCount: 200 })).toMatchObject({ target: 50 });
    expect(gap({ requestedCount: 500, kind: 'seed' })).toMatchObject({ needed: 500, target: 200 });
    // seed: the count is the target bucket size, no multiplier
    expect(
      gap({ requestedCount: 100, kind: 'seed', mode: 'random_per_student', available: 40 }),
    ).toMatchObject({
      needed: 100,
      target: 60,
    });
  });
});

describe('IST day boundaries (budgets reset at midnight India time)', () => {
  it('a UTC time after 18:30 belongs to the next IST day', () => {
    const t = new Date('2026-12-01T19:00:00Z'); // 00:30 IST on Dec 2
    expect(istDate(t)).toBe('2026-12-02');
    expect(istDayStart(t).toISOString()).toBe('2026-12-01T18:30:00.000Z');
    expect(nextIstMidnight(t).toISOString()).toBe('2026-12-02T18:30:00.000Z');
  });
  it('a UTC time before 18:30 is the same IST day', () => {
    const t = new Date('2026-12-01T10:00:00Z');
    expect(istDate(t)).toBe('2026-12-01');
    expect(istDayStart(t).toISOString()).toBe('2026-11-30T18:30:00.000Z');
  });
});

describe('verification decision (spec §6.6, US-2.4)', () => {
  const r = (chosenIndex: number | null, confidence = 0.9, issues: string[] = []) => ({
    chosenIndex,
    confidence,
    issues,
  });
  it('auto_verified only on match + confidence ≥ 0.7 + no blocking issue', () => {
    expect(decideStatus(r(2), 2, 0.7)).toEqual({ status: 'auto_verified', match: true });
    expect(decideStatus(r(1), 2, 0.7)).toEqual({ status: 'needs_review', match: false });
    expect(decideStatus(r(2, 0.69), 2, 0.7).status).toBe('needs_review');
    expect(decideStatus(r(null), 2, 0.7).status).toBe('needs_review');
  });
  it.each(['multiple_correct', 'ambiguous', 'factually_wrong', 'no_correct_option'])('%s blocks', (issue) => {
    expect(decideStatus(r(2, 0.95, [issue]), 2, 0.7).status).toBe('needs_review');
  });
  it('out_of_syllabus and language_error do not block (spec)', () => {
    expect(decideStatus(r(2, 0.95, ['out_of_syllabus', 'language_error']), 2, 0.7).status).toBe(
      'auto_verified',
    );
  });
});

describe('settings (app_settings over env)', () => {
  it('stored values override defaults; invalid or unknown keys are ignored', () => {
    const s = mergeSettings([
      { key: 'aiDailyBudgetUsd', value: 5 },
      { key: 'poolMultiplier', value: 'lots' },
      { key: 'somethingElse', value: 1 },
    ]);
    expect(s.aiDailyBudgetUsd).toBe(5);
    expect(s.poolMultiplier).toBe(defaultSettings().poolMultiplier);
    expect(s).not.toHaveProperty('somethingElse');
  });
  it('per-user quota override wins', () => {
    const s = { ...defaultSettings(), quotaOverrides: { 'u-1': 500 } };
    expect(quotaFor(s, 'u-1')).toBe(500);
    expect(quotaFor(s, 'u-2')).toBe(200);
  });
  it('default banned phrases include Sanskrit', () => {
    expect(defaultSettings().bannedPhrases).toContain('सर्वे उपर्युक्ताः');
  });
});

describe('mapLimit (verify 5 at a time)', () => {
  it('keeps order and never runs more than the limit at once', async () => {
    let running = 0;
    let peak = 0;
    const out = await mapLimit([5, 1, 4, 2, 3, 6, 7], 3, async (x) => {
      running++;
      peak = Math.max(peak, running);
      await new Promise((r) => setTimeout(r, x));
      running--;
      return x * 10;
    });
    expect(out).toEqual([50, 10, 40, 20, 30, 60, 70]);
    expect(peak).toBeLessThanOrEqual(3);
  });
});
