/**
 * Unit tests for the pure decision logic of the generation pipeline (src/modules/generation).
 *
 * What it proves (AI-plan §4 S2, §7 Testing; spec §6.4, §6.6; US-2.4):
 * - planner: the "bank first, AI last" gap maths (how many questions to generate, if any).
 * - budget: the India (IST, UTC+5:30) day boundaries that daily AI budgets and quotas reset on.
 * - verify: when an AI-verified question is auto_verified vs. sent to needs_review.
 * - settings: admin settings stored in app_settings override the env defaults safely, and
 *   per-user quota overrides.
 * - mapLimit: the small concurrency helper that verifies a few questions at a time.
 *
 * How to run: `npm test` (unit suite) or `npx vitest run tests/unit/pipeline.test.ts`.
 * Needs nothing external: no DB, no Redis, no AI provider. The DB-backed parts of the pipeline
 * are covered by tests/integration/pipeline.int.test.ts.
 */
import { describe, expect, it } from 'vitest';
import { istDate, istDayStart, nextIstMidnight } from '../../src/modules/generation/budget';
import { computeGap, roundUp, type GapInput } from '../../src/modules/generation/planner';
import { mapLimit } from '../../src/modules/generation/processors/generate';
import { defaultSettings, mergeSettings, quotaFor } from '../../src/modules/generation/settings';
import { decideStatus } from '../../src/modules/generation/verify';

/**
 * Run computeGap with the spec's default settings, changing only the fields in `over`.
 * Defaults: a teacher asks for 20 questions for a 'fixed' paper, on-demand job, bank empty,
 * POOL_MULTIPLIER 2, MIN_BATCH 10, MAX_JOB_SIZE 50, seed jobs capped at 200.
 */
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

// Admin exact-N jobs: the admin's number is generated as is, whatever the bank holds.
describe('computeGap: exact jobs', () => {
  it('ignores the bank: target = count even when the bank already has enough', () => {
    expect(gap({ kind: 'exact', requestedCount: 7, available: 500 })).toEqual({
      action: 'generate',
      available: 500,
      needed: 7,
      target: 7,
    });
  });
  it('no batch rounding and no pool multiplier', () => {
    expect(gap({ kind: 'exact', requestedCount: 13, mode: 'random_per_student' })).toMatchObject({ target: 13 });
  });
  it('capped at the seed limit (200)', () => {
    expect(gap({ kind: 'exact', requestedCount: 500 })).toMatchObject({ target: 200 });
  });
});

// Spec §6.4: count what the bank has first; the AI only fills the measured shortfall, rounded
// up to MIN_BATCH and capped, so we never pay for questions we already have.
describe('planner gap maths (spec §6.4)', () => {
  // roundUp rounds up to a multiple of the step, and leaves exact multiples alone.
  it('roundUp', () => {
    expect(roundUp(26, 10)).toBe(30);
    expect(roundUp(30, 10)).toBe(30);
    expect(roundUp(1, 10)).toBe(10);
  });

  // Scenario: a fixed paper of 20 and the bank already has 20.
  // Expect: 'use_bank' → no job is created and no AI money is spent.
  it('enough in the bank → use_bank (no job, no AI)', () => {
    expect(gap({ available: 20 })).toEqual({ action: 'use_bank', available: 20, needed: 20 });
  });

  // Scenario: a random-per-student paper of 20 needs a pool of 20 × 2 = 40 so students get
  // different sets.
  // Expect: with 39 available we still generate (shortfall 1, rounded up to MIN_BATCH = 10);
  // with exactly 40 the bank is enough.
  it('random_per_student needs count × POOL_MULTIPLIER', () => {
    expect(gap({ mode: 'random_per_student', available: 39 })).toEqual({
      action: 'generate',
      available: 39,
      needed: 40,
      target: 10,
    });
    expect(gap({ mode: 'random_per_student', available: 40 }).action).toBe('use_bank');
  });

  // The worked example from spec §6.4: needed 40, available 14 → shortfall 26 → rounded up
  // to 30 (under the cap of 50) → target 30.
  it('spec example: needed 40, available 14 → target 30', () => {
    expect(gap({ mode: 'random_per_student', available: 14 })).toMatchObject({ needed: 40, target: 30 });
  });

  // Scenario: very large requests. One request must never start a huge, expensive job.
  // Expect: on-demand 200 → capped at MAX_JOB_SIZE 50; a seed job (admin pre-filling the bank)
  // of 500 → capped at 200. For seed jobs the count is the wanted bucket size, so the pool
  // multiplier is NOT applied even with random_per_student: needed 100, available 40 → 60.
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

// Daily AI budget and teacher quotas reset at midnight India time (IST = UTC + 5:30), which is
// 18:30 UTC of the previous day. Getting this wrong would reset budgets 5.5 hours off.
describe('IST day boundaries (budgets reset at midnight India time)', () => {
  // 19:00 UTC on Dec 1 is 00:30 IST on Dec 2 → the IST date is Dec 2, that day started at
  // 18:30 UTC Dec 1, and the next reset is 18:30 UTC Dec 2.
  it('a UTC time after 18:30 belongs to the next IST day', () => {
    const t = new Date('2026-12-01T19:00:00Z'); // 00:30 IST on Dec 2
    expect(istDate(t)).toBe('2026-12-02');
    expect(istDayStart(t).toISOString()).toBe('2026-12-01T18:30:00.000Z');
    expect(nextIstMidnight(t).toISOString()).toBe('2026-12-02T18:30:00.000Z');
  });
  // 10:00 UTC on Dec 1 is 15:30 IST on Dec 1 → same date; that IST day began 18:30 UTC Nov 30.
  it('a UTC time before 18:30 is the same IST day', () => {
    const t = new Date('2026-12-01T10:00:00Z');
    expect(istDate(t)).toBe('2026-12-01');
    expect(istDayStart(t).toISOString()).toBe('2026-11-30T18:30:00.000Z');
  });
});

// Spec §6.6 / US-2.4: a question is auto_verified only if the independent verifier picked the
// same answer as the key, was confident enough, and reported no blocking issue. Everything else
// goes to a human (needs_review). Wrong keys are caught by this rule.
describe('verification decision (spec §6.6, US-2.4)', () => {
  /** A verifier result: chosen option, confidence (default 0.9) and issues (default none). */
  const r = (chosenIndex: number | null, confidence = 0.9, issues: string[] = []) => ({
    chosenIndex,
    confidence,
    issues,
  });
  // Key is option 2, minimum confidence 0.7 in every case below.
  // Expect: same answer + 0.9 → auto_verified (match true); different answer → needs_review
  // (match false: likely a wrong key); same answer but 0.69 (just under 0.7) → needs_review;
  // verifier chose nothing (null) → needs_review.
  it('auto_verified only on match + confidence ≥ 0.7 + no blocking issue', () => {
    expect(decideStatus(r(2), 2, 0.7)).toEqual({ status: 'auto_verified', match: true });
    expect(decideStatus(r(1), 2, 0.7)).toEqual({ status: 'needs_review', match: false });
    expect(decideStatus(r(2, 0.69), 2, 0.7).status).toBe('needs_review');
    expect(decideStatus(r(null), 2, 0.7).status).toBe('needs_review');
  });
  // One test per blocking issue: even with a match and high confidence (0.95), any of these
  // means the question itself is faulty, so a human must look → needs_review.
  it.each(['multiple_correct', 'ambiguous', 'factually_wrong', 'no_correct_option'])('%s blocks', (issue) => {
    expect(decideStatus(r(2, 0.95, [issue]), 2, 0.7).status).toBe('needs_review');
  });
  // These two issues are shown to reviewers as warnings but, per the spec, do NOT block
  // auto-verification (the answer key itself is still correct).
  it('out_of_syllabus and language_error do not block (spec)', () => {
    expect(decideStatus(r(2, 0.95, ['out_of_syllabus', 'language_error']), 2, 0.7).status).toBe(
      'auto_verified',
    );
  });
});

// Admin AI settings: env gives the defaults, rows in the app_settings table override them.
describe('settings (app_settings over env)', () => {
  // Scenario: stored rows contain a valid value, an invalid value and an unknown key.
  // Expect: the valid budget (5) is used; 'lots' is not a number so poolMultiplier keeps its
  // default; the unknown key is dropped. A bad row in the DB must never break generation.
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
  // Scenario: user u-1 has a personal daily quota override of 500.
  // Expect: u-1 gets 500; everyone else gets the default teacher daily quota (200).
  it('per-user quota override wins', () => {
    const s = { ...defaultSettings(), quotaOverrides: { 'u-1': 500 } };
    expect(quotaFor(s, 'u-1')).toBe(500);
    expect(quotaFor(s, 'u-2')).toBe(200);
  });
  // The built-in banned-phrase list (used when the admin has not set one) includes the
  // Sanskrit "all of the above".
  it('default banned phrases include Sanskrit', () => {
    expect(defaultSettings().bannedPhrases).toContain('सर्वे उपर्युक्ताः');
  });
});

// The generate processor verifies a batch with limited concurrency (5 at a time) so it does
// not flood the AI provider with parallel calls (rate limits / 429s).
describe('mapLimit (verify 5 at a time)', () => {
  // Scenario: 7 tasks with different durations (each waits x ms), limit 3.
  // Steps: `running` counts tasks in progress; `peak` remembers the highest value seen.
  // Expect: results are in INPUT order (even though short tasks finish first), and never more
  // than 3 tasks ran at the same time.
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
