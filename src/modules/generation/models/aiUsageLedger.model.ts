import {
  DataTypes,
  Model,
  type CreationOptional,
  type InferAttributes,
  type InferCreationAttributes,
} from 'sequelize';
import { sequelize } from '../../../config/db.config';
import { timestampNow, uuidPk } from '../../../db/columns';
import { AI_PROVIDERS, AI_PURPOSES, type AiProvider, type AiPurpose } from '../../../shared/enums';

/**
 * Spec §5.4 ai_usage_ledger: one row per AI call attempt (generate / verify / embed),
 * including failed attempts and retries. No FKs on purpose (like audit_log): the cost record
 * must survive anything. Index `ai_usage_day` is in bootstrap.sql.
 *
 * Rows are written by ../ledger.ts (through repo.insertLedgerRow) and never updated
 * (`updatedAt: false`). budget.ts sums cost_usd_micros since 00:00 IST for the daily cap, and
 * the admin usage report groups these rows by day/model/purpose/user.
 */
export class AiUsageLedger extends Model<
  InferAttributes<AiUsageLedger>,
  InferCreationAttributes<AiUsageLedger>
> {
  /** Primary key (uuid). */
  declare id: CreationOptional<string>;
  /** Tenant the cost is charged to (the requester's tenant). */
  declare tenantId: string;
  /** User who caused the call, or null. */
  declare userId: string | null;
  /** Generation job the call belongs to, or null (e.g. verifying an authored question). */
  declare jobId: string | null;
  /** AI provider: 'gemini' | 'fake' | 'ollama'. */
  declare provider: AiProvider;
  /** Model id used for the call. */
  declare model: string;
  /** What the call was for: 'generate' | 'verify' | 'embed'. */
  declare purpose: AiPurpose;
  /** Prompt tokens sent. Default 0. */
  declare inputTokens: CreationOptional<number>;
  /** Tokens the model returned. Default 0. */
  declare outputTokens: CreationOptional<number>;
  /** Cost of this attempt in micro-USD (1 USD = 1,000,000), priced from MODEL_PRICING. BIGINT. Default 0. */
  declare costUsdMicros: CreationOptional<number>;
  /** Call duration in milliseconds, or null if unknown. */
  declare latencyMs: number | null;
  /** false when the attempt failed (failed attempts are still recorded). */
  declare success: boolean;
  /** When the call happened; the time used for daily budgets and reports. */
  declare createdAt: CreationOptional<Date>;
}

AiUsageLedger.init(
  {
    id: uuidPk(),
    tenantId: { type: DataTypes.UUID, allowNull: false },
    userId: { type: DataTypes.UUID, allowNull: true },
    jobId: { type: DataTypes.UUID, allowNull: true },
    provider: {
      type: DataTypes.TEXT,
      allowNull: false,
      validate: { isIn: [AI_PROVIDERS as unknown as string[]] },
    },
    model: { type: DataTypes.TEXT, allowNull: false },
    purpose: {
      type: DataTypes.TEXT,
      allowNull: false,
      validate: { isIn: [AI_PURPOSES as unknown as string[]] },
    },
    inputTokens: { type: DataTypes.INTEGER, allowNull: false, defaultValue: 0 },
    outputTokens: { type: DataTypes.INTEGER, allowNull: false, defaultValue: 0 },
    costUsdMicros: { type: DataTypes.BIGINT, allowNull: false, defaultValue: 0 },
    latencyMs: { type: DataTypes.INTEGER, allowNull: true },
    success: { type: DataTypes.BOOLEAN, allowNull: false },
    createdAt: timestampNow(),
  },
  { sequelize, tableName: 'ai_usage_ledger', modelName: 'AiUsageLedger', updatedAt: false },
);
