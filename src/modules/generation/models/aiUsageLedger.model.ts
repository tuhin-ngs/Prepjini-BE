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
 */
export class AiUsageLedger extends Model<
  InferAttributes<AiUsageLedger>,
  InferCreationAttributes<AiUsageLedger>
> {
  declare id: CreationOptional<string>;
  declare tenantId: string;
  declare userId: string | null;
  declare jobId: string | null;
  declare provider: AiProvider;
  declare model: string;
  declare purpose: AiPurpose;
  declare inputTokens: CreationOptional<number>;
  declare outputTokens: CreationOptional<number>;
  declare costUsdMicros: CreationOptional<number>;
  declare latencyMs: number | null;
  declare success: boolean;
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
