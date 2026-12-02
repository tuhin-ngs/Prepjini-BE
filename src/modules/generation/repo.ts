import type { Transaction } from 'sequelize';
import { AiUsageLedger } from './models/aiUsageLedger.model';

/**
 * Generation module queries. Only this module's tables (generation_jobs, ai_usage_ledger,
 * app_settings). Anything on `questions` goes through questionbank/service.ts (house rule).
 */

export interface LedgerRow {
  tenantId: string;
  userId: string | null;
  jobId: string | null;
  provider: AiUsageLedger['provider'];
  model: string;
  purpose: AiUsageLedger['purpose'];
  inputTokens: number;
  outputTokens: number;
  costUsdMicros: number;
  latencyMs: number | null;
  success: boolean;
}

/** System-only: one ai_usage_ledger row per AI call attempt. */
export const insertLedgerRow = (row: LedgerRow, t?: Transaction) =>
  AiUsageLedger.create(row, { transaction: t });
