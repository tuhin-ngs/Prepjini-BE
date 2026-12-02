/**
 * Gap maths of spec §6.4, as pure functions (the DB/Redis side is in service.ts).
 * "Bank first, AI last": the AI only fills the measured shortfall.
 */
export type SelectionMode = 'random_per_student' | 'fixed';

export interface GapInput {
  requestedCount: number;
  available: number;
  mode: SelectionMode;
  kind: 'on_demand' | 'seed';
  poolMultiplier: number;
  minBatch: number;
  maxJobSize: number;
  /** Seed jobs may go up to this (spec: 200). */
  seedMaxJobSize: number;
}

export type GapResult =
  | { action: 'use_bank'; available: number; needed: number }
  | { action: 'generate'; available: number; needed: number; target: number };

/** Round n up to a multiple of step (step ≥ 1). */
export const roundUp = (n: number, step: number) => Math.ceil(n / step) * step;

/**
 * needed = count × POOL_MULTIPLIER for per-student random papers, else count.
 * Enough in the bank → use_bank (no job, no AI call). Otherwise target = the shortfall rounded
 * up to MIN_BATCH and capped at MAX_JOB_SIZE (seed jobs: up to 200).
 */
export const computeGap = (i: GapInput): GapResult => {
  const needed =
    i.kind === 'seed'
      ? i.requestedCount
      : i.mode === 'random_per_student'
        ? Math.ceil(i.requestedCount * i.poolMultiplier)
        : i.requestedCount;
  if (i.available >= needed) return { action: 'use_bank', available: i.available, needed };
  const shortfall = roundUp(needed - i.available, Math.max(1, i.minBatch));
  const cap = i.kind === 'seed' ? i.seedMaxJobSize : i.maxJobSize;
  return { action: 'generate', available: i.available, needed, target: Math.min(shortfall, cap) };
};
