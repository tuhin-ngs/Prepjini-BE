import {
  DataTypes,
  Model,
  type CreationOptional,
  type InferAttributes,
  type InferCreationAttributes,
} from 'sequelize';
import { sequelize } from '../../../config/db.config';
import { fk, timestampNow, uuidPk } from '../../../db/columns';
import {
  GENERATION_JOB_KINDS,
  GENERATION_JOB_STATUSES,
  LANGUAGES,
  type GenerationJobKind,
  type GenerationJobStatus,
  type Language,
} from '../../../shared/enums';

/**
 * Spec §5.4 generation_jobs + AI-plan additions (`paused`, prompt_version, rejection_counts,
 * cost_usd_micros, resume_at). CHECKs and the `one_active_job_per_bucket` partial unique index
 * live in src/db/bootstrap.sql ("AI" section).
 */
export class GenerationJob extends Model<
  InferAttributes<GenerationJob>,
  InferCreationAttributes<GenerationJob>
> {
  declare id: CreationOptional<string>;
  declare tenantId: string;
  declare requestedBy: string;
  declare subtopicId: string;
  declare language: Language;
  declare difficulty: number;
  declare kind: GenerationJobKind;
  declare requestedCount: number;
  declare availableCount: number;
  declare targetCount: number;
  declare producedCount: CreationOptional<number>;
  declare acceptedCount: CreationOptional<number>;
  declare flaggedCount: CreationOptional<number>;
  declare status: GenerationJobStatus;
  declare promptVersion: string;
  /** Rejected items by reason, e.g. { near_dup: 3, banned_phrase: 1 } (US-2.3). */
  declare rejectionCounts: CreationOptional<Record<string, number>>;
  declare costUsdMicros: CreationOptional<number>;
  declare error: CreationOptional<string | null>;
  declare resumeAt: CreationOptional<Date | null>;
  declare createdAt: CreationOptional<Date>;
  declare updatedAt: CreationOptional<Date>;
  declare startedAt: CreationOptional<Date | null>;
  declare finishedAt: CreationOptional<Date | null>;
}

GenerationJob.init(
  {
    id: uuidPk(),
    tenantId: fk('tenants'),
    requestedBy: fk('users'),
    subtopicId: fk('taxonomy_nodes'),
    language: {
      type: DataTypes.TEXT,
      allowNull: false,
      validate: { isIn: [LANGUAGES as unknown as string[]] },
    },
    difficulty: { type: DataTypes.SMALLINT, allowNull: false, validate: { min: 1, max: 3 } },
    kind: {
      type: DataTypes.TEXT,
      allowNull: false,
      validate: { isIn: [GENERATION_JOB_KINDS as unknown as string[]] },
    },
    requestedCount: { type: DataTypes.INTEGER, allowNull: false },
    availableCount: { type: DataTypes.INTEGER, allowNull: false },
    targetCount: { type: DataTypes.INTEGER, allowNull: false },
    producedCount: { type: DataTypes.INTEGER, allowNull: false, defaultValue: 0 },
    acceptedCount: { type: DataTypes.INTEGER, allowNull: false, defaultValue: 0 },
    flaggedCount: { type: DataTypes.INTEGER, allowNull: false, defaultValue: 0 },
    status: {
      type: DataTypes.TEXT,
      allowNull: false,
      validate: { isIn: [GENERATION_JOB_STATUSES as unknown as string[]] },
    },
    promptVersion: { type: DataTypes.TEXT, allowNull: false },
    rejectionCounts: { type: DataTypes.JSONB, allowNull: false, defaultValue: {} },
    costUsdMicros: { type: DataTypes.BIGINT, allowNull: false, defaultValue: 0 },
    error: { type: DataTypes.TEXT, allowNull: true },
    resumeAt: { type: DataTypes.DATE, allowNull: true },
    createdAt: timestampNow(),
    updatedAt: timestampNow(),
    startedAt: { type: DataTypes.DATE, allowNull: true },
    finishedAt: { type: DataTypes.DATE, allowNull: true },
  },
  { sequelize, tableName: 'generation_jobs', modelName: 'GenerationJob' },
);
