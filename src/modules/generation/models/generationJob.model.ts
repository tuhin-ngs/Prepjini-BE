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
 *
 * One row = one request to the AI to add questions to one bucket (subtopic + language +
 * difficulty). Created by service.ts planGeneration(), processed by processors/generate.ts.
 * Only one job per bucket may be queued/running/paused at a time (the partial unique index);
 * other requests for the same bucket "attach" to it. Read/write it through ../repo.ts.
 */
export class GenerationJob extends Model<
  InferAttributes<GenerationJob>,
  InferCreationAttributes<GenerationJob>
> {
  /** Primary key (uuid). The same id is used as the BullMQ job id. */
  declare id: CreationOptional<string>;
  /** Tenant (school) of the requester. */
  declare tenantId: string;
  /** User who started the job. */
  declare requestedBy: string;
  /** Bucket part 1: the subtopic (taxonomy_nodes.id). */
  declare subtopicId: string;
  /** Bucket part 2: 'en' | 'hi' | 'sa'. */
  declare language: Language;
  /** Bucket part 3: 1, 2 or 3. */
  declare difficulty: number;
  /** 'on_demand' (bank shortfall), 'seed' (admin pre-fills the bank) or 'exact' (admin: exactly N new). */
  declare kind: GenerationJobKind;
  /** Questions the user asked for (the request's `count`). */
  declare requestedCount: number;
  /** Questions already in the bank when the job was planned. */
  declare availableCount: number;
  /** Questions the job tries to add (planner.ts computeGap). Also what the teacher quota counts. */
  declare targetCount: number;
  /** Items the model returned so far (before checks). Default 0. */
  declare producedCount: CreationOptional<number>;
  /** Items saved to the bank so far (passed checks + dedupe). Default 0. */
  declare acceptedCount: CreationOptional<number>;
  /** Saved items that got needs_review from verification. Default 0. */
  declare flaggedCount: CreationOptional<number>;
  /** exact jobs: AI-verified items published straight away. Default 0. */
  declare publishedCount: CreationOptional<number>;
  /**
   * exact jobs only. false = stop after N questions are saved (passed or not);
   * true = keep generating until N are AI-verified (failed ones still go to review). Default false.
   */
  declare untilVerified: CreationOptional<boolean>;
  /** The teacher's question request this job fulfils (requests module), else null. */
  declare requestId: CreationOptional<string | null>;
  /** queued | running | paused | completed | partially_completed | failed | cancelled. */
  declare status: GenerationJobStatus;
  /** Version of the generation prompt the job uses. */
  declare promptVersion: string;
  /** Rejected items by reason, e.g. { near_dup: 3, banned_phrase: 1 } (US-2.3). */
  declare rejectionCounts: CreationOptional<Record<string, number>>;
  /** Total AI cost of this job in micro-USD (1 USD = 1,000,000). BIGINT in the DB. Default 0. */
  declare costUsdMicros: CreationOptional<number>;
  /** Error message when the job failed, else null. */
  declare error: CreationOptional<string | null>;
  /** For a budget-paused job: when it resumes (next 00:00 IST). Null otherwise. */
  declare resumeAt: CreationOptional<Date | null>;
  declare createdAt: CreationOptional<Date>;
  declare updatedAt: CreationOptional<Date>;
  /** When the worker started running it; null until then. */
  declare startedAt: CreationOptional<Date | null>;
  /** When it reached a final status; null until then. */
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
    publishedCount: { type: DataTypes.INTEGER, allowNull: false, defaultValue: 0 },
    untilVerified: { type: DataTypes.BOOLEAN, allowNull: false, defaultValue: false },
    requestId: { type: DataTypes.UUID, allowNull: true },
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
