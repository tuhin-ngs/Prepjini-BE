/**
 * Gap maths of spec §6.4 ("cache-first" planning), as pure functions with no DB or Redis.
 * The DB/Redis side (counting the bank, locks, creating the job) is in service.ts
 * `planGeneration()`, which calls computeGap().
 *
 * Idea: "Bank first, AI last". We first count questions already in the bank; the AI only fills
 * the measured shortfall, so we never pay for questions we already have.
 */

/**
 * How a paper picks its questions:
 * - 'random_per_student': each student gets a different random set, so the bank needs a bigger
 *   pool than the paper size (count × POOL_MULTIPLIER).
 * - 'fixed': every student gets the same questions, so `count` questions are enough.
 */
export type SelectionMode = 'random_per_student' | 'fixed';

/** Everything computeGap() needs. All counts are numbers of questions in one bucket. */
export interface GapInput {
  /** Questions the user asked for (for seed jobs: the wanted bucket size). */
  requestedCount: number;
  /** Usable questions already in the bank for this bucket (as counted for the requester's tenant). */
  available: number;
  /** Paper selection mode (see SelectionMode). Ignored for seed jobs. */
  mode: SelectionMode;
  /**
   * 'on_demand' = questions needed now; 'seed' = an admin pre-fills the bank;
   * 'exact' = an admin wants exactly requestedCount NEW questions (the bank is not consulted).
   */
  kind: 'on_demand' | 'seed' | 'exact';
  /** POOL_MULTIPLIER setting (≥ 1, default 2): pool size factor for random_per_student papers. */
  poolMultiplier: number;
  /** MIN_BATCH setting (default 10): the shortfall is rounded up to a multiple of this. */
  minBatch: number;
  /** MAX_JOB_SIZE setting (default 50): the most questions one on-demand job may generate. */
  maxJobSize: number;
  /** Seed jobs may go up to this (spec: 200). */
  seedMaxJobSize: number;
}

/**
 * Result of computeGap():
 * - 'use_bank': the bank already has enough; no job and no AI call.
 * - 'generate': start (or attach to) a job that tries to add `target` questions.
 * `available` and `needed` are echoed back so the API can show them to the user.
 */
export type GapResult =
  | { action: 'use_bank'; available: number; needed: number }
  | { action: 'generate'; available: number; needed: number; target: number };

/**
 * Round n up to a multiple of step (step ≥ 1).
 * Example: roundUp(26, 10) = 30; roundUp(30, 10) = 30.
 */
export const roundUp = (n: number, step: number) => Math.ceil(n / step) * step;

/**
 * needed = count × POOL_MULTIPLIER for per-student random papers, else count.
 * Enough in the bank → use_bank (no job, no AI call). Otherwise target = the shortfall rounded
 * up to MIN_BATCH and capped at MAX_JOB_SIZE (seed jobs: up to 200).
 *
 * Steps:
 * 1. Work out `needed`:
 *    - seed job → requestedCount as is (a seed fills a bucket to a size; no paper, no multiplier);
 *    - on-demand random_per_student → ceil(requestedCount × poolMultiplier);
 *    - on-demand fixed → requestedCount.
 * 2. If available ≥ needed → 'use_bank'.
 * 3. Shortfall = needed − available, rounded UP to a multiple of minBatch, so a job never
 *    asks for an odd small number. Math.max(1, …) guards against a minBatch below 1.
 * 4. Cap it: maxJobSize for on-demand jobs, seedMaxJobSize (200) for seed jobs, so one request
 *    can never start a huge, expensive job.
 *
 * Spec example (on-demand, random_per_student, count 20, POOL_MULTIPLIER 2, MIN_BATCH 10,
 * MAX_JOB_SIZE 50): needed = 40, available = 14 → shortfall 26 → rounded up to 30 → min(30, 50)
 * → target = 30.
 */
export const computeGap = (i: GapInput): GapResult => {
  // exact: the admin decides the number; never use_bank, no rounding, capped like seed jobs
  if (i.kind === 'exact') {
    const target = Math.min(Math.max(1, i.requestedCount), i.seedMaxJobSize);
    return { action: 'generate', available: i.available, needed: target, target };
  }
  // 1. how many questions the bank must hold
  const needed =
    i.kind === 'seed'
      ? i.requestedCount
      : i.mode === 'random_per_student'
        ? Math.ceil(i.requestedCount * i.poolMultiplier)
        : i.requestedCount;
  // 2. enough already → no AI
  if (i.available >= needed) return { action: 'use_bank', available: i.available, needed };
  // 3. shortfall rounded up to a whole batch
  const shortfall = roundUp(needed - i.available, Math.max(1, i.minBatch));
  // 4. never more than one job may produce
  const cap = i.kind === 'seed' ? i.seedMaxJobSize : i.maxJobSize;
  return { action: 'generate', available: i.available, needed, target: Math.min(shortfall, cap) };
};
